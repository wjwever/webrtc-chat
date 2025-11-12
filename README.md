## 启动方式
```bash
npm i --save-dev
node server.js
```
## 前言

作为一名开发者，我最近深入研究了WebRTC技术，并从零实现了一个完整的[P2P](https://zhida.zhihu.com/search?content_id=751333210&content_type=Answer&match_order=1&q=P2P&zhida_source=entity)视频通话应用。今天想把这个过程分享出来，希望能帮助到对实时音视频技术感兴趣的朋友。

WebRTC（Web Real-Time Communication）是一项革命性的技术，它让浏览器原生支持点对点的实时音视频通信。相比传统的C/S架构，WebRTC的P2P模式有着巨大的优势：**音视频数据直接在浏览器之间传输，不经过服务器，延迟更低、带宽成本更小**。

本文将从架构设计、核心代码到实战技巧，全方位解析WebRTC P2P视频通话的实现。文章较长，建议收藏慢慢看。

## 一、架构设计：三个核心组件

### 1.1 整体架构图

在开始编码之前，我们需要理解WebRTC应用的整体架构。一个完整的WebRTC P2P应用包含三个核心部分：

```text
┌─────────────────┐         ┌─────────────────┐         ┌─────────────────┐
│   用户A浏览器    │         │   信令服务器     │          │   用户B浏览器     │
│  (P2P Client)   │◄───────►│  (Socket.IO)    │◄───────►│  (P2P Client)   │
└─────────────────┘         └─────────────────┘         └─────────────────┘
        │                                                         │
        │                                                         │
        └─────────────────WebRTC P2P连接──────────────────────────┘
                     (音视频数据直接传输，不经过服务器)
```

这个架构有两个重要特点：

1. **信令服务器**：用于交换连接信息（[SDP](https://zhida.zhihu.com/search?content_id=751333210&content_type=Answer&match_order=1&q=SDP&zhida_source=entity)、[ICE候选](https://zhida.zhihu.com/search?content_id=751333210&content_type=Answer&match_order=1&q=ICE候选&zhida_source=entity)），但**不传输**音视频数据
2. **P2P直连**：一旦连接建立，音视频数据直接在浏览器之间传输

### 1.2 为什么需要信令服务器？

很多初学者会有疑问：既然是P2P，为什么还需要服务器？

答案是：**两个浏览器需要先"互相认识"，才能建立直接连接**。信令服务器就像一个"媒人"，帮助双方交换以下信息：

- **SDP（会话描述协议）**：包含编解码器、分辨率、网络信息等
- **ICE候选**：可能的连接路径（本地IP、公网IP、中继地址等）

一旦交换完成，双方就建立了P2P连接，后续的音视频数据就不再经过服务器了。

## 二、核心代码实现

### 2.1 WebRTCManager核心类

首先，我们创建一个管理类来封装所有WebRTC相关的逻辑：

```text
class WebRTCManager {
    constructor() {
        this.socket = null;              // Socket.IO连接（信令通道）
        this.localStream = null;         // 本地媒体流（摄像头+麦克风）
        this.remoteStream = null;        // 远程媒体流（对方的视频音频）
        this.peerConnection = null;      // WebRTC连接对象
        this.roomId = null;              // 当前房间ID
        this.userId = null;              // 当前用户ID
        this.remoteUserId = null;        // 通话对方的用户ID
        this.isInitiator = false;        // 是否为呼叫发起方
        
        // ICE服务器配置（用于NAT穿透）
        this.iceServers = {
            iceServers: [
                { urls: 'stun:stun.l.google.com:19302' }  // Google的STUN服务器
            ]
        };
    }
}
```

这个类的设计思路是：**将所有状态集中管理，将所有操作封装成方法**。这样代码结构清晰，易于维护。

### 2.2 建立信令连接

信令连接是整个流程的第一步：

```text
async initializeSocket(serverUrl) {
    // 1. 创建Socket.IO连接到信令服务器
    this.socket = io(serverUrl);
    
    // 2. 设置所有事件监听器
    this.setupSocketHandlers();
}

setupSocketHandlers() {
    // 连接成功
    this.socket.on('connect', () => {
        console.log('✅ 连接到信令服务器');
    });
    
    // 收到offer
    this.socket.on('offer', async (data) => {
        await this.handleOffer(data);
    });
    
    // 收到answer
    this.socket.on('answer', async (data) => {
        await this.handleAnswer(data);
    });
    
    // 收到ICE候选
    this.socket.on('ice-candidate', (data) => {
        this.handleIceCandidate(data);
    });
}
```

### 2.3 获取本地媒体流

在建立连接之前，我们需要先获取用户的摄像头和麦克风权限：

```text
async getLocalStream() {
    try {
        // 1. 先检测可用设备（避免请求不存在的设备）
        const devices = await navigator.mediaDevices.enumerateDevices();
        const hasVideo = devices.some(d => d.kind === 'videoinput');
        const hasAudio = devices.some(d => d.kind === 'audioinput');
        
        // 2. 构建媒体约束
        const constraints = {
            video: hasVideo ? {
                width: { ideal: 1280, max: 1920 },
                height: { ideal: 720, max: 1080 },
                facingMode: 'user'
            } : false,
            audio: hasAudio ? {
                echoCancellation: true,      // 回声消除
                noiseSuppression: true,       // 噪声抑制
                autoGainControl: true         // 自动增益
            } : false
        };
        
        // 3. 请求媒体访问权限
        this.localStream = await navigator.mediaDevices.getUserMedia(constraints);
        
        // 4. 显示在本地video元素中
        document.getElementById('localVideo').srcObject = this.localStream;
        
        console.log('✅ 已获取本地媒体流');
    } catch (error) {
        console.error('❌ 获取媒体设备失败:', error);
        // 根据不同错误类型给出提示
        if (error.name === 'NotAllowedError') {
            alert('请允许访问摄像头和麦克风');
        }
    }
}
```

**重要提示**：

- 必须在HTTPS环境下才能获取媒体权限（localhost除外）
- 用户可能拒绝权限，需要做好错误处理
- 建议先检测设备再请求，避免不必要的错误

### 2.4 创建PeerConnection

`RTCPeerConnection`是WebRTC的核心API，负责建立P2P连接：

```text
createPeerConnection() {
    // 1. 创建连接对象
    this.peerConnection = new RTCPeerConnection(this.iceServers);
    
    // 2. 添加本地媒体轨道
    this.localStream.getTracks().forEach(track => {
        this.peerConnection.addTrack(track, this.localStream);
    });
    
    // 3. 监听远程流
    this.peerConnection.ontrack = (event) => {
        this.remoteStream = event.streams[0];
        document.getElementById('remoteVideo').srcObject = this.remoteStream;
        console.log('  收到远程流');
    };
    
    // 4. 监听ICE候选
    this.peerConnection.onicecandidate = (event) => {
        if (event.candidate) {
            // 发送ICE候选给对方
            this.socket.emit('ice-candidate', {
                targetUserId: this.remoteUserId,
                candidate: event.candidate,
                roomId: this.roomId
            });
        }
    };
    
    // 5. 监听连接状态
    this.peerConnection.oniceconnectionstatechange = () => {
        const state = this.peerConnection.iceConnectionState;
        console.log('  ICE连接状态:', state);
        
        if (state === 'connected' || state === 'completed') {
            console.log('  P2P连接建立成功！');
        } else if (state === 'failed') {
            console.error('❌ P2P连接失败');
        }
    };
}
```

### 2.5 发起呼叫（Offer-Answer模型）

WebRTC使用"Offer-Answer"模型建立连接。发起方创建Offer，接收方回复Answer：

```text
// 发起呼叫（用户A）
async startCall(targetUserId) {
    this.remoteUserId = targetUserId;
    this.isInitiator = true;
    
    // 1. 创建PeerConnection
    this.createPeerConnection();
    
    // 2. 创建Offer（SDP会话描述）
    const offer = await this.peerConnection.createOffer();
    
    // 3. 设置本地描述
    await this.peerConnection.setLocalDescription(offer);
    
    // 4. 通过信令服务器发送Offer给对方
    this.socket.emit('offer', {
        targetUserId: targetUserId,
        offer: offer,
        roomId: this.roomId
    });
    
    console.log('  已发送Offer');
}
<br/>// 接收呼叫（用户B）
async handleOffer(data) {
    this.remoteUserId = data.from;
    
    // 1. 创建PeerConnection
    this.createPeerConnection();
    
    // 2. 设置远程描述（接收到的Offer）
    await this.peerConnection.setRemoteDescription(data.offer);
    
    // 3. 创建Answer
    const answer = await this.peerConnection.createAnswer();
    
    // 4. 设置本地描述
    await this.peerConnection.setLocalDescription(answer);
    
    // 5. 发送Answer给对方
    this.socket.emit('answer', {
        targetUserId: data.from,
        answer: answer,
        roomId: this.roomId
    });
    
    console.log('  已发送Answer');
}r/>
// 接收Answer（用户A）
async handleAnswer(data) {
    // 设置远程描述（接收到的Answer）
    await this.peerConnection.setRemoteDescription(data.answer);
    console.log('✅ SDP交换完成');
}
```

### 2.6 ICE候选交换

SDP交换完成后，还需要交换ICE候选来建立实际的网络连接：

```text
async handleIceCandidate(data) {
    try {
        if (this.peerConnection && data.candidate) {
            // 添加对方的ICE候选到连接中
            await this.peerConnection.addIceCandidate(data.candidate);
            console.log('✅ 已添加远程ICE候选');
        }
    } catch (error) {
        console.error('❌ 添加ICE候选失败:', error);
    }
}
```

## 三、完整的通话建立流程

让我用一个序列图来展示整个流程：

```text
用户A                     信令服务器                    用户B
  |                           |                           |
  |---join-room-------------->|                           |
  |<--room-joined-------------|                           |
  |                           |<----join-room-------------|
  |<--user-joined-------------|-----room-joined---------->|
  |                           |                           |
  |---getUserMedia----------->|                           |
  |<--localStream-------------|                           |
  |                           |                           |
  |---createPeerConnection--->|                           |
  |---createOffer------------>|                           |
  |---setLocalDescription---->|                           |
  |---emit('offer')---------->|                           |
  |                           |-----forward offer-------->|
  |                           |                           |<--createPeerConnection
  |                           |                           |<--setRemoteDescription
  |                           |                           |<--createAnswer
  |                           |                           |<--setLocalDescription
  |                           |<----emit('answer')--------|
  |<--forward answer----------|                           |
  |---setRemoteDescription--->|                           |
  |                           |                           |
  |---emit('ice-candidate')-->|-----forward ICE---------->|
  |<--forward ICE-------------|<----emit('ice-candidate')-|
  |---addIceCandidate-------->|                           |<--addIceCandidate
  |                           |                           |
  |<===========P2P连接建立(音视频直接传输)================>|
```

整个流程可以分为三个阶段：

1. **信令阶段**：双方通过信令服务器交换SDP和ICE候选
2. **连接阶段**：浏览器尝试建立P2P连接
3. **通信阶段**：P2P连接建立成功，开始传输音视频

## 四、媒体控制功能

### 4.1 切换摄像头和麦克风

```text
// 切换视频
toggleVideo() {
    const videoTrack = this.localStream.getVideoTracks()[0];
    if (videoTrack) {
        videoTrack.enabled = !videoTrack.enabled;
        console.log(`  摄像头 ${videoTrack.enabled ? '开启' : '关闭'}`);
    }
}
<br/>// 切换音频
toggleAudio() {
    const audioTrack = this.localStream.getAudioTracks()[0];
    if (audioTrack) {
        audioTrack.enabled = !audioTrack.enabled;
        console.log(`  麦克风 ${audioTrack.enabled ? '开启' : '关闭'}`);
    }
}
```

**注意**：

- `enabled = false` 只是停止发送数据，不会释放设备
- 要完全释放设备，需要调用 `track.stop()`

### 4.2 挂断通话

```text
hangUp() {
    // 1. 关闭PeerConnection
    if (this.peerConnection) {
        this.peerConnection.close();
        this.peerConnection = null;
    }
    
    // 2. 清除远程视频
    document.getElementById('remoteVideo').srcObject = null;
    
    // 3. 重置状态
    this.remoteUserId = null;
    this.isInitiator = false;
    
    console.log('  通话已挂断');
}
```

## 五、关键技术概念深入解析

### 5.1 SDP（会话描述协议）

SDP是一种文本格式，描述了媒体会话的所有信息。一个典型的SDP包含：

```SDP
v=0
o=- 123456789 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0 1
m=video 9 UDP/TLS/RTP/SAVPF 96 97
c=IN IP4 0.0.0.0
a=rtcp:9 IN IP4 0.0.0.0
a=ice-ufrag:abcd
a=ice-pwd:1234567890
a=rtpmap:96 VP8/90000
m=audio 9 UDP/TLS/RTP/SAVPF 111
a=rtpmap:111 opus/48000/2
```

主要包含：

- **媒体类型**：video、audio
- **编解码器**：VP8、H.264、Opus等
- **网络信息**：IP地址、端口
- **ICE凭据**：用于NAT穿透

### 5.2 ICE（交互式连接建立）

ICE是一种NAT穿透技术，它会收集多种候选地址：

1. **Host候选**：本地IP地址（如192.168.1.100）
2. **Server Reflexive候选**：STUN服务器发现的公网IP
3. **Relay候选**：[TURN](https://zhida.zhihu.com/search?content_id=751333210&content_type=Answer&match_order=1&q=TURN&zhida_source=entity)中继服务器地址

浏览器会自动尝试所有候选，选择最优路径建立连接。

### 5.3 STUN vs TURN

**STUN（Session Traversal Utilities for NAT）**：

- 帮助发现公网IP地址
- 适用于简单NAT场景
- 免费，但成功率约70-80%

**TURN（Traversal Using Relays around NAT）**：

- 提供中继服务器转发数据
- 适用于复杂NAT场景（如对称型NAT）
- 需要服务器资源，但成功率接近100%

配置示例：

```text
iceServers: [
    // STUN服务器
    { urls: 'stun:stun.l.google.com:19302' },
    
    // TURN服务器
    {
        urls: 'turn:your-turn-server.com:3478',
        username: 'username',
        credential: 'password'
    }
]
```

## 六、常见问题与解决方案

### 6.1 连接失败怎么办？

**问题现象**：ICE连接状态变为 `failed`

**可能原因**：

1. **防火墙阻止**：UDP端口被阻止
2. **对称型NAT**：需要TURN服务器
3. **网络环境差**：丢包率过高

**解决方案**：

```javascript
// 监听连接失败
this.peerConnection.oniceconnectionstatechange = () => {
    const state = this.peerConnection.iceConnectionState;
    
    if (state === 'failed') {
        console.log('尝试重启ICE...');
        // 重启ICE连接
        this.peerConnection.restartIce();
    }
};
```

### 6.2 音视频不同步怎么办？

**问题现象**：画面和声音对不上

**原因**：通常是网络抖动导致

**解决方案**：

```javascript
// 设置媒体约束
const constraints = {
    video: {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 }  // 限制帧率
    },
    audio: {
        echoCancellation: true,
        noiseSuppression: true,
        sampleRate: 48000  // 固定采样率
    }
};
```

### 6.3 设备权限被拒绝怎么办？

**问题现象**：`NotAllowedError`

**解决方案**：

```javascript
try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
} catch (error) {
    if (error.name === 'NotAllowedError') {
        // 引导用户重新授权
        alert('请在浏览器设置中允许访问摄像头和麦克风');
        
        // 提供设置页面链接
        if (navigator.userAgent.indexOf('Chrome') > -1) {
            console.log('Chrome设置: chrome://settings/content/camera');
        }
    }
}
```

## 七、性能优化建议

### 7.1 动态调整视频质量

```javascript
async adjustVideoQuality(quality) {
    const sender = this.peerConnection
        .getSenders()
        .find(s => s.track.kind === 'video');
    
    const parameters = sender.getParameters();
    
    if (quality === 'high') {
        parameters.encodings[0].maxBitrate = 2000000;  // 2Mbps
    } else if (quality === 'low') {
        parameters.encodings[0].maxBitrate = 500000;   // 500kbps
    }
    
    await sender.setParameters(parameters);
}
```

### 7.2 监控网络质量

```javascript
setInterval(async () => {
    const stats = await this.peerConnection.getStats();
    
    stats.forEach(report => {
        if (report.type === 'inbound-rtp' && report.kind === 'video') {
            console.log('接收比特率:', report.bytesReceived);
            console.log('丢包率:', report.packetsLost);
            console.log('抖动:', report.jitter);
        }
    });
}, 1000);
```

### 7.3 资源清理

```javascript
// 离开房间时清理资源
leaveRoom() {
    // 关闭连接
    if (this.peerConnection) {
        this.peerConnection.close();
    }
    
    // 停止所有媒体轨道
    if (this.localStream) {
        this.localStream.getTracks().forEach(track => {
            track.stop();
        });
    }
    
    // 清除视频元素
    document.getElementById('localVideo').srcObject = null;
    document.getElementById('remoteVideo').srcObject = null;
}
```

## 八、生产环境部署建议

### 8.1 HTTPS强制

WebRTC在生产环境**必须**使用HTTPS：

```javascript
server {
    listen 443 ssl http2;
    server_name example.com;
    
    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;
    
    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
}
```

### 8.2 搭建TURN服务器

推荐使用coturn：

```bash
# 安装coturn
apt-get install coturn

# 配置文件 /etc/turnserver.conf
listening-port=3478
external-ip=YOUR_PUBLIC_IP
realm=yourdomain.com
fingerprint
lt-cred-mech
user=username:password

# 启动服务
systemctl start coturn
```

### 8.3 负载均衡

对于高并发场景，需要对信令服务器做负载均衡：

```javascript
// 使用Redis适配器实现多服务器
const io = require('socket.io')(server);
const redisAdapter = require('socket.io-redis');

io.adapter(redisAdapter({ 
    host: 'localhost', 
    port: 6379 
}));
```

