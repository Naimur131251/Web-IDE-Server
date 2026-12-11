<div align="center">

# 🖥️ Web IDE — Sandboxed Terminal Server

**Isolated, Docker-backed terminal microservice for the Web IDE.**

Executes user shell sessions inside ephemeral, locked-down Docker containers using **Node.js**, **Socket.io**, and **node-pty**.

[![Node.js](https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Docker](https://img.shields.io/badge/Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)](https://www.docker.com)
[![Socket.io](https://img.shields.io/badge/Socket.io-010101?style=for-the-badge&logo=socketdotio&logoColor=white)](https://socket.io)

[⚙️ Architecture](#-how-it-works) • [🛡️ Sandbox Security](#️-sandbox-specifications) • [🚀 VPS Deployment](#-vps-deployment) • [💻 Local Dev](#-local-development-no-docker)

</div>

---

> **Hosting Note:** Because this service manages persistent WebSocket connections and spawns Docker containers, it requires a dedicated **VPS (1–2 GB RAM recommended)**. It cannot run on serverless platforms like Vercel, and free-tier hosts (like Render) will spin down active terminal sessions.

---

## ⚙️ How It Works

```text
[Browser (xterm.js)] ──(1. Request Ticket)──▶ [Next.js API (/api/terminal-ticket)]
        │                                                 │
        │◀────────────(2. 2-Min HMAC Ticket)──────────────┘
        │
        └──(3. Socket.io + Ticket + Files)──▶ [Terminal Server (node-pty)]
                                                          │
                                              (4. Mount /workspace)
                                                          ▼
                                             [Isolated Docker Container]
```

1. **Ticket Generation:** A logged-in user clicks **"Terminal চালু করো"** in the IDE, prompting the Next.js backend to issue a 2-minute HMAC-signed ticket (`/api/terminal-ticket`) using `TERMINAL_SECRET`.
2. **Socket Connection:** The browser connects to this server via Socket.io, passing the signed ticket and current project files.
3. **Container Provisioning:** Project files are written to a temporary directory and mounted to `/workspace` inside a fresh Docker container.
4. **Live I/O Stream:** Keystrokes and terminal output stream seamlessly via `xterm.js ↔ Socket.io ↔ node-pty ↔ Docker`.
5. **Auto-Cleanup:** Once the session ends or times out, the container and temporary files are immediately destroyed.

> **⚠️ Current Limitation:** File modifications made directly inside the terminal are **not** synced back to the browser editor yet.

---

## 🛡️ Sandbox Specifications

Every user session runs in a strictly isolated container with pre-installed runtimes (**Node.js, Python 3, GCC/G++, Git**) and the following security limits:

| Constraint | Limit / Policy |
| :--- | :--- |
| **Network Access** | Disabled (`--network none`) |
| **Memory Limit** | `512 MB` RAM |
| **CPU Allocation** | `1 vCPU` |
| **Filesystem** | Read-only root filesystem (writable only in `/workspace`) |
| **Permissions** | Non-root container user |
| **Session Timeout** | `10 minutes` max per session |

---

## 🚀 VPS Deployment

### 1. Install Dependencies & Build Tools
Ensure **Docker**, **Node.js 20+**, and native build tools (required to compile `node-pty`) are installed on your VPS:

```bash
# Ubuntu / Debian build tools
sudo apt-get update && sudo apt-get install -y python3 make g++

cd server
npm install
```

### 2. Build the Sandbox Docker Image
```bash
docker build -f Dockerfile.sandbox -t web-ide-sandbox:latest .
```

### 3. Configure Environment Variables
```bash
cp .env.example .env
```

Edit `.env` and set your secrets:
```env
TERMINAL_SECRET=your_super_secret_key
CLIENT_ORIGIN=https://vercel.app
```

Load the environment variables into your shell:
```bash
set -a; source .env; set +a
```

### 4. Start Server with PM2
Use **PM2** so the terminal server stays alive and automatically restarts on VPS reboot:

```bash
npm install -g pm2
pm2 start index.js --name web-ide-terminal
pm2 save
```

<details>
<summary><b>🔒 Configure HTTPS with Caddy (Recommended)</b></summary>
<br>

Browsers require `wss://` (secure WebSockets) when your frontend is hosted on HTTPS. Use **Caddy** for automatic SSL certificates:

```caddyfile
terminal.your-domain.com {
    reverse_proxy localhost:4000
}
```
*(Replace `terminal.your-domain.com` with your actual subdomain.)*

</details>

### 5. Connect the Frontend (Vercel)
Add the following environment variables to your Vercel project settings and redeploy:

```env
NEXT_PUBLIC_TERMINAL_URL=https://terminal.your-domain.com
TERMINAL_SECRET=<same_secret_as_server_.env>
```

---

## 💻 Local Development (No Docker)

For quick local testing without building Docker containers, you can run the terminal directly on your host machine's shell:

> **🚨 Security Warning:** Never enable `ALLOW_LOCAL_SHELL=1` in production—it exposes your host machine's shell directly to the client.

**1. Start the Terminal Server:**
```bash
TERMINAL_SECRET=dev-secret ALLOW_LOCAL_SHELL=1 npm start
```

**2. Update Client `.env.local`:**
```env
NEXT_PUBLIC_TERMINAL_URL=http://localhost:4000
TERMINAL_SECRET=dev-secret
```

---

<div align="center">

Part of the **[Web IDE](https://naimur-web-ide.vercel.app/)** project by **MD Naimur Rahman (Coder)**

</div>
