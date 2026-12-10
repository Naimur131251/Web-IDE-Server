// Web IDE terminal server (Phase 8)
// One file, plain JavaScript — run this on a VPS with Docker installed.
//
// Flow: the Next.js app gives a logged-in user a short-lived signed
// ticket (HMAC with TERMINAL_SECRET). The browser connects here with
// that ticket + the project files. We write the files to a temp folder
// and start a locked-down Docker container with that folder mounted
// at /workspace. Keystrokes go through node-pty <-> Socket.io <-> xterm.js.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const pty = require("node-pty");

const PORT = process.env.PORT || 4000;
const TERMINAL_SECRET = process.env.TERMINAL_SECRET || "";
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || "*";
const SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || "web-ide-sandbox:latest";
// Local development only: run the host shell instead of Docker.
// NEVER enable this on a public server — anyone with a ticket
// would get a shell on the host itself.
const ALLOW_LOCAL_SHELL = process.env.ALLOW_LOCAL_SHELL === "1";

const SESSION_LIMIT_MS = 10 * 60 * 1000;
const IDLE_LIMIT_MS = 5 * 60 * 1000;
const MAX_FILES = 200;
const MAX_TOTAL_BYTES = 1_000_000;

if (!TERMINAL_SECRET) {
  console.error(
    "TERMINAL_SECRET env is required (same value as in the client).",
  );
  process.exit(1);
}

const app = express();
app.get("/", (req, res) => res.json({ ok: true, service: "web-ide-terminal" }));
app.get("/health", (req, res) => res.json({ ok: true }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: CLIENT_ORIGIN, methods: ["GET", "POST"] },
});

// Ticket format: base64url(JSON {sub, exp}) + "." + base64url(HMAC-SHA256)
function verifyTicket(ticket) {
  if (typeof ticket !== "string") return null;
  const [payload, signature] = ticket.split(".");
  if (!payload || !signature) return null;
  const expected = crypto
    .createHmac("sha256", TERMINAL_SECRET)
    .update(payload)
    .digest("base64url");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!data.sub || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function writeWorkspace(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-ide-"));
  let total = 0;
  for (const file of files.slice(0, MAX_FILES)) {
    const safe = path
      .normalize(String(file.path || ""))
      .replace(/^(\.\.[/\\])+/, "");
    if (!safe || safe.startsWith("..")) continue;
    const content = String(file.content ?? "");
    total += content.length;
    if (total > MAX_TOTAL_BYTES) break;
    const target = path.join(dir, safe);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

io.use((socket, next) => {
  const user = verifyTicket(socket.handshake.auth?.ticket);
  if (!user) {
    console.log(
      "Terminal connection rejected: bad or expired ticket (check TERMINAL_SECRET matches the client).",
    );
    return next(new Error("UNAUTHORIZED"));
  }
  console.log("Terminal client connected:", user.sub);
  socket.data.userId = user.sub;
  next();
});

io.on("connection", (socket) => {
  let shell = null;
  let workspaceDir = null;
  let idleTimer = null;
  let sessionTimer = null;

  const cleanup = () => {
    clearTimeout(idleTimer);
    clearTimeout(sessionTimer);
    if (shell) {
      try {
        shell.kill();
      } catch {}
      shell = null;
    }
    if (workspaceDir) {
      fs.rm(workspaceDir, { recursive: true, force: true }, () => {});
      workspaceDir = null;
    }
  };

  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      socket.emit("terminal:output", "\r\n[terminal closed: idle timeout]\r\n");
      socket.disconnect(true);
    }, IDLE_LIMIT_MS);
  };

  socket.on("terminal:start", ({ files, cols, rows } = {}) => {
    if (shell) return;
    workspaceDir = writeWorkspace(Array.isArray(files) ? files : []);

    const termCols = Math.min(Math.max(cols || 80, 20), 300);
    const termRows = Math.min(Math.max(rows || 24, 5), 100);

    if (ALLOW_LOCAL_SHELL) {
      const localShell =
        process.env.SHELL ||
        (process.platform === "win32" ? "powershell.exe" : "bash");
      shell = pty.spawn(localShell, [], {
        name: "xterm-256color",
        cols: termCols,
        rows: termRows,
        cwd: workspaceDir,
        env: { ...process.env, TERM: "xterm-256color" },
      });
    } else {
      shell = pty.spawn(
        "docker",
        [
          "run",
          "--rm",
          "-it",
          "--network",
          "none",
          "--memory",
          "512m",
          "--cpus",
          "1",
          "--pids-limit",
          "128",
          "--read-only",
          "--tmpfs",
          "/tmp:rw,size=64m",
          "--user",
          "1000:1000",
          "-v",
          `${workspaceDir}:/workspace`,
          "-w",
          "/workspace",
          "-e",
          "TERM=xterm-256color",
          "-e",
          "HOME=/workspace",
          SANDBOX_IMAGE,
          "bash",
        ],
        {
          name: "xterm-256color",
          cols: termCols,
          rows: termRows,
          cwd: workspaceDir,
          env: process.env,
        },
      );
    }

    shell.onData((data) => socket.emit("terminal:output", data));
    shell.onExit(({ exitCode }) => {
      socket.emit(
        "terminal:output",
        `\r\n[process exited with code ${exitCode}]\r\n`,
      );
      socket.emit("terminal:exit");
      cleanup();
    });

    sessionTimer = setTimeout(() => {
      socket.emit(
        "terminal:output",
        "\r\n[terminal closed: session limit]\r\n",
      );
      socket.disconnect(true);
    }, SESSION_LIMIT_MS);
    armIdleTimer();
    socket.emit("terminal:ready");
  });

  socket.on("terminal:input", (data) => {
    if (shell && typeof data === "string") {
      shell.write(data);
      armIdleTimer();
    }
  });

  socket.on("terminal:resize", ({ cols, rows } = {}) => {
    if (shell && cols && rows) {
      shell.resize(
        Math.min(Math.max(cols, 20), 300),
        Math.min(Math.max(rows, 5), 100),
      );
    }
  });

  socket.on("disconnect", cleanup);
});

server.listen(PORT, () => {
  console.log(
    `Terminal server on :${PORT} (${ALLOW_LOCAL_SHELL ? "LOCAL SHELL - dev only" : `Docker sandbox ${SANDBOX_IMAGE}`})`,
  );
});
