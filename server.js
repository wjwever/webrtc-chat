const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');

class MemorySignalingServer {
    constructor() {
        this.app = express();
        this.server = http.createServer(this.app);
        this.io = socketIo(this.server, {
            cors: {
                origin: "*",
                methods: ["GET", "POST"]
            },
            transports: ['polling', 'websocket'],
            allowEIO3: true
        });

        // 内存存储结构
        this.rooms = new Map();        // roomId -> Room object
        this.users = new Map();        // socketId -> User object
        this.connections = new Map();  // socketId -> roomId

        this.setupMiddleware();
        this.setupSocketHandlers();

        // 定期清理空闲房间
        this.setupCleanupInterval();
    }

    setupMiddleware() {
        // 安全中间件 - 配置CSP允许内联脚本
        this.app.use(helmet({
            contentSecurityPolicy: {
                directives: {
                    defaultSrc: ["'self'"],
                    scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
                    styleSrc: ["'self'", "'unsafe-inline'"],
                    imgSrc: ["'self'", "data:", "https:"],
                    connectSrc: ["'self'", "ws:", "wss:"],
                    fontSrc: ["'self'"],
                    objectSrc: ["'none'"],
                    mediaSrc: ["'self'"],
                    frameSrc: ["'none'"],
                },
            },
        }));
        this.app.use(compression());

        // 速率限制
        const limiter = rateLimit({
            windowMs: 1 * 60 * 1000, // 1分钟
            max: 100, // 限制每个IP每分钟100个请求
            message: '请求过于频繁，请稍后再试'
        });
        this.app.use(limiter);

        // 静态文件服务
        this.app.use(express.static(__dirname));

        // 确保根路径返回 index.html
        this.app.get('/', (req, res) => {
            res.sendFile(path.join(__dirname, 'index.html'));
        });
        this.app.use(express.json());

        // 健康检查端点
        this.app.get('/health', (req, res) => {
            res.json(this.getHealthStatus());
        });

        // 房间状态端点
        this.app.get('/rooms', (req, res) => {
            res.json(this.getRoomsStatus());
        });
    }

    setupSocketHandlers() {
        this.io.on('connection', (socket) => {
            console.log(`✅ 用户连接: ${socket.id}`);
            console.log(`  当前连接数: ${this.io.engine.clientsCount}`);
            console.log(`  客户端IP: ${socket.handshake.address}`);
            console.log(`  传输方式: ${socket.conn.transport.name}`);

            // 立即发送一个测试事件到客户端
            socket.emit('connection-test', {
                message: '连接成功',
                socketId: socket.id,
                timestamp: new Date().toISOString()
            });

            console.log(`  已发送连接测试事件到: ${socket.id}`);

            // 用户认证（可选）
            socket.on('authenticate', (data) => {
                this.handleAuthenticate(socket, data);
            });

            // 加入房间
            socket.on('join-room', (data) => {
                console.log(`  收到join-room事件:`, data);
                this.handleJoinRoom(socket, data);
            });

            // WebRTC 信令
            socket.on('offer', (data) => {
                this.handleOffer(socket, data);
            });

            socket.on('answer', (data) => {
                this.handleAnswer(socket, data);
            });

            socket.on('ice-candidate', (data) => {
                this.handleIceCandidate(socket, data);
            });

            // 离开房间
            socket.on('leave-room', (data) => {
                this.handleLeaveRoom(socket, data);
            });

            // 发送消息
            socket.on('send-message', (data) => {
                this.handleSendMessage(socket, data);
            });

            // 断开连接
            socket.on('disconnect', (reason) => {
                console.log(`❌ 用户断开: ${socket.id}, 原因: ${reason}`);
                this.handleDisconnect(socket);
            });

            // 连接错误
            socket.on('error', (error) => {
                console.log(`❌ Socket错误: ${socket.id}, 错误: ${error.message}`);
            });
        });

        // 全局错误处理
        this.io.on('connect_error', (error) => {
            console.log(`❌ Socket.IO连接错误: ${error.message}`);
        });
    }

    // 用户认证处理
    handleAuthenticate(socket, data) {
        const { userId, userInfo = {} } = data;

        const user = {
            id: userId || socket.id,
            socketId: socket.id,
            userInfo: {
                name: userInfo.name || `用户_${socket.id.substring(0, 8)}`,
                ...userInfo
            },
            joinedAt: new Date().toISOString(),
            lastActive: Date.now()
        };

        this.users.set(socket.id, user);
        socket.userId = user.id;

        socket.emit('authenticated', { userId: user.id });
        console.log(`用户认证: ${user.id}`);
    }

    // 加入房间处理
    handleJoinRoom(socket, data) {
        const { roomId, userId, userInfo = {} } = data;
        console.log(`用户加入房间: ${userId}`);
        if (!roomId) {
            socket.emit('error', { message: '房间ID不能为空' });
            return;
        }

        try {
            // 确保用户信息存在
            if (!this.users.has(socket.id)) {
                this.handleAuthenticate(socket, { userId, userInfo });
            }

            const user = this.users.get(socket.id);
            user.lastActive = Date.now();

            // 如果用户已经在其他房间，先离开
            if (this.connections.has(socket.id)) {
                const oldRoomId = this.connections.get(socket.id);
                this.leaveRoom(socket, oldRoomId);
            }

            // 创建或获取房间
            if (!this.rooms.has(roomId)) {
                this.createRoom(roomId);
            }

            const room = this.rooms.get(roomId);

            // 检查房间人数限制
            if (room.users.size >= (room.settings.maxUsers || 10)) {
                socket.emit('error', { message: '房间已满' });
                return;
            }

            // 加入房间
            room.users.set(socket.id, user);
            this.connections.set(socket.id, roomId);
            socket.join(roomId);

            // 更新用户房间信息
            user.roomId = roomId;

            // 通知房间内其他用户
            socket.to(roomId).emit('user-joined', {
                userId: user.id,
                userInfo: user.userInfo,
                socketId: socket.id
            });

            // 发送当前房间用户列表给新用户
            const roomUsers = this.getRoomUsers(roomId);
            socket.emit('room-joined', {
                roomId,
                users: roomUsers.filter(u => u.socketId !== socket.id)
            });

            console.log(`用户 ${user.id} 加入房间 ${roomId}, 当前人数: ${room.users.size}`);

        } catch (error) {
            console.error('加入房间错误:', error);
            socket.emit('error', { message: '加入房间失败' });
        }
    }

    // 创建房间
    createRoom(roomId) {
        const room = {
            id: roomId,
            createdAt: new Date().toISOString(),
            lastActivity: Date.now(),
            users: new Map(),
            settings: {
                maxUsers: 10,
                allowGuests: true
            }
        };

        this.rooms.set(roomId, room);
        console.log(`创建房间: ${roomId}`);
        return room;
    }

    // 处理 Offer
    handleOffer(socket, data) {
        const { targetUserId, offer, roomId } = data;

        if (!targetUserId || !offer) {
            socket.emit('error', { message: '缺少必要参数' });
            return;
        }

        const user = this.users.get(socket.id);
        if (!user) {
            socket.emit('error', { message: '用户未认证' });
            return;
        }

        // 转发给目标用户
        socket.to(roomId).emit('offer', {
            from: user.id,
            fromSocketId: socket.id,
            offer,
            roomId
        });

        console.log(`转发offer: ${user.id} -> ${targetUserId}`);
    }

    // 处理 Answer
    handleAnswer(socket, data) {
        const { targetUserId, answer, roomId } = data;

        if (!targetUserId || !answer) {
            socket.emit('error', { message: '缺少必要参数' });
            return;
        }

        const user = this.users.get(socket.id);
        if (!user) {
            socket.emit('error', { message: '用户未认证' });
            return;
        }

        // 转发给目标用户
        socket.to(roomId).emit('answer', {
            from: user.id,
            fromSocketId: socket.id,
            answer,
            roomId
        });

        console.log(`转发answer: ${user.id} -> ${targetUserId}`);
    }

    // 处理 ICE 候选
    handleIceCandidate(socket, data) {
        const { targetUserId, candidate, roomId } = data;

        if (!candidate) {
            socket.emit('error', { message: '缺少候选信息' });
            return;
        }

        const user = this.users.get(socket.id);
        if (!user) {
            socket.emit('error', { message: '用户未认证' });
            return;
        }

        // 转发给目标用户
        socket.to(roomId).emit('ice-candidate', {
            from: user.id,
            fromSocketId: socket.id,
            candidate,
            roomId
        });
    }

    // 处理消息发送
    handleSendMessage(socket, data) {
        const { message, roomId, type = 'text' } = data;

        const user = this.users.get(socket.id);
        if (!user || !roomId) {
            socket.emit('error', { message: '发送消息失败' });
            return;
        }

        const messageData = {
            id: uuidv4(),
            from: user.id,
            fromUserInfo: user.userInfo,
            message,
            type,
            timestamp: new Date().toISOString()
        };

        // 广播给房间内所有用户（包括自己）
        this.io.to(roomId).emit('new-message', messageData);
    }

    // 离开房间
    handleLeaveRoom(socket, data) {
        const { roomId } = data || {};
        const actualRoomId = roomId || this.connections.get(socket.id);

        if (actualRoomId) {
            this.leaveRoom(socket, actualRoomId);
        }
    }

    // 离开房间实现
    leaveRoom(socket, roomId) {
        const user = this.users.get(socket.id);
        const room = this.rooms.get(roomId);

        if (room && user) {
            // 从房间移除用户
            room.users.delete(socket.id);
            this.connections.delete(socket.id);
            socket.leave(roomId);

            // 通知其他用户
            socket.to(roomId).emit('user-left', {
                userId: user.id,
                socketId: socket.id
            });

            // 如果房间为空，清理房间
            if (room.users.size === 0) {
                this.rooms.delete(roomId);
                console.log(`清理空房间: ${roomId}`);
            }

            console.log(`用户 ${user.id} 离开房间 ${roomId}, 剩余人数: ${room.users.size}`);
        }
    }

    // 处理断开连接
    handleDisconnect(socket) {
        console.log(`用户断开连接: ${socket.id}`);

        // 离开所有房间
        if (this.connections.has(socket.id)) {
            const roomId = this.connections.get(socket.id);
            this.leaveRoom(socket, roomId);
        }

        // 清理用户信息
        this.users.delete(socket.id);
    }

    // 获取房间用户列表
    getRoomUsers(roomId) {
        const room = this.rooms.get(roomId);
        if (!room) return [];

        return Array.from(room.users.values()).map(user => ({
            userId: user.id,
            socketId: user.socketId,
            userInfo: user.userInfo
        }));
    }

    // 获取健康状态
    getHealthStatus() {
        return {
            status: 'ok',
            timestamp: new Date().toISOString(),
            connections: this.io.engine.clientsCount,
            rooms: this.rooms.size,
            users: this.users.size,
            uptime: process.uptime()
        };
    }

    // 获取房间状态
    getRoomsStatus() {
        const roomsInfo = {};

        this.rooms.forEach((room, roomId) => {
            roomsInfo[roomId] = {
                userCount: room.users.size,
                createdAt: room.createdAt,
                lastActivity: new Date(room.lastActivity).toISOString()
            };
        });

        return {
            totalRooms: this.rooms.size,
            totalUsers: this.users.size,
            rooms: roomsInfo
        };
    }

    // 设置定期清理
    setupCleanupInterval() {
        // 每5分钟清理一次空闲用户和房间
        setInterval(() => {
            this.cleanupInactiveUsers();
        }, 5 * 60 * 1000);
    }

    // 清理非活跃用户
    cleanupInactiveUsers() {
        const now = Date.now();
        const inactiveThreshold = 30 * 60 * 1000; // 30分钟

        this.users.forEach((user, socketId) => {
            if (now - user.lastActive > inactiveThreshold) {
                console.log(`清理非活跃用户: ${user.id}`);

                // 离开房间
                if (user.roomId) {
                    const socket = this.io.sockets.sockets.get(socketId);
                    if (socket) {
                        this.leaveRoom(socket, user.roomId);
                    }
                }

                // 删除用户
                this.users.delete(socketId);
            }
        });
    }

    // 启动服务器
    start(port = 8000) {
        this.server.listen(port, '0.0.0.0', () => {
            console.log(`  信令服务器运行在端口 ${port}`);
            console.log(`  健康检查: http://localhost:${port}/health`);
            console.log(`  房间状态: http://localhost:${port}/rooms`);
            console.log(`  存储模式: 内存存储`);
            console.log(`  绑定到所有网络接口 (0.0.0.0:${port})`);
        });
    }
}

// 启动服务器
const signalingServer = new MemorySignalingServer();
signalingServer.start(process.env.PORT || 8000);

module.exports = MemorySignalingServer;
