# Terminal server (Phase 8)

Runs user terminals in locked-down Docker containers. Needs a VPS
with Docker — it cannot run on Vercel (serverless) and Render free
will sleep, so a small VPS (1–2 GB RAM) is the right home.

## How it works

1. Logged-in user clicks "Terminal চালু করো" in the IDE.
2. The Next.js app issues a 2-minute signed ticket
   (`/api/terminal-ticket`, HMAC with `TERMINAL_SECRET`).
3. Browser connects here (Socket.io) with the ticket + project files.
4. Files are written to a temp folder, a Docker container starts with
   that folder at `/workspace` — no network, 512 MB RAM, 1 CPU,
   read-only root, non-root user, 10-minute session limit.
5. Keystrokes flow xterm.js <-> Socket.io <-> node-pty <-> container.

Note: files changed inside the terminal are NOT synced back to the
editor yet. The container is deleted when the session ends.

## VPS setup

```bash
# 1. Install Docker + Node 20 + build tools (node-pty compiles natively)
#    apt-get install -y python3 make g++
cd server
npm install

# 2. Build the sandbox image (node, python3, gcc/g++, git)
docker build -f Dockerfile.sandbox -t web-ide-sandbox:latest .

# 3. Configure
cp .env.example .env   # set TERMINAL_SECRET + CLIENT_ORIGIN
set -a; source .env; set +a

# 4. Run (use pm2 or systemd so it restarts on reboot)
npm install -g pm2
pm2 start index.js --name web-ide-terminal
```

Then put HTTPS in front (Caddy is easiest):

```
terminal.your-domain.com {
    reverse_proxy localhost:4000
}
```

Finally set these on the client (Vercel env / `.env.local`) and redeploy:

```
NEXT_PUBLIC_TERMINAL_URL=https://terminal.your-domain.com
TERMINAL_SECRET=<same secret as server/.env>
```

## Local development (no Docker)

```bash
TERMINAL_SECRET=dev-secret ALLOW_LOCAL_SHELL=1 npm start
```

This runs your host shell — only ever on your own machine.
Client `.env.local`:

```
NEXT_PUBLIC_TERMINAL_URL=http://localhost:4000
TERMINAL_SECRET=dev-secret
```
