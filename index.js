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
const { spawn } = require("child_process");

const PORT = process.env.PORT || 4000;
const TERMINAL_SECRET = process.env.TERMINAL_SECRET || "";
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || "*";
const SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || "web-ide-sandbox:latest";
// Run the host shell instead of Docker. On a public server this is
// only safe when TERMINAL_OWNER_EMAIL is set: then ONLY that one
// account's ticket is accepted, so the host shell is never exposed
// to other users. Without the owner email, local shell stays a
// local-development-only mode and production refuses to start.
const ALLOW_LOCAL_SHELL = process.env.ALLOW_LOCAL_SHELL === "1";
const TERMINAL_OWNER_EMAIL = (process.env.TERMINAL_OWNER_EMAIL || "")
  .trim()
  .toLowerCase();

const SESSION_LIMIT_MS = 10 * 60 * 1000;
const IDLE_LIMIT_MS = 5 * 60 * 1000;
const MAX_FILES = 200;
const MAX_TOTAL_BYTES = 1_000_000;

if (
  ALLOW_LOCAL_SHELL &&
  process.env.NODE_ENV === "production" &&
  !TERMINAL_OWNER_EMAIL
) {
  console.error(
    "ALLOW_LOCAL_SHELL in production requires TERMINAL_OWNER_EMAIL (owner-only terminal). Refusing to start.",
  );
  process.exit(1);
}
if (CLIENT_ORIGIN === "*" && !ALLOW_LOCAL_SHELL) {
  console.warn(
    "WARNING: CLIENT_ORIGIN is * — set it to your deployed client origin (e.g. https://your-ide.vercel.app) in production.",
  );
}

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

// Environment for the shell: never leak server secrets into it,
// even for the owner (a stray `env` command should show nothing).
function shellEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/SECRET|TOKEN|PASSWORD|_KEY$|API_KEY/i.test(key)) continue;
    env[key] = value;
  }
  env.TERM = "xterm-256color";
  return env;
}

io.use((socket, next) => {
  const user = verifyTicket(socket.handshake.auth?.ticket);
  if (!user) {
    console.log(
      "Terminal connection rejected: bad or expired ticket (check TERMINAL_SECRET matches the client).",
    );
    return next(new Error("UNAUTHORIZED"));
  }
  // Host shell = owner only. Other logged-in users get the
  // restricted terminal (whitelisted commands, own workspace only).
  // Docker sandbox mode stays open to every logged-in user.
  const email = String(user.email || "")
    .trim()
    .toLowerCase();
  socket.data.isOwner =
    Boolean(TERMINAL_OWNER_EMAIL) && email === TERMINAL_OWNER_EMAIL;
  console.log(
    "Terminal client connected:",
    user.sub,
    socket.data.isOwner ? "(owner)" : "(restricted)",
  );
  socket.data.userId = user.sub;
  next();
});

// ---------- Restricted terminal (non-owner users, host-shell mode) ----------
// No real shell: each line is parsed here, only whitelisted commands
// run, paths are confined to the session workspace, output and time
// are capped. This is what makes the terminal safe to open to every
// logged-in user on a host without Docker.
const RESTRICTED_HELP = [
  "সীমাবদ্ধ terminal — চলবে এমন command:",
  "  ls [folder]        file-এর তালিকা",
  "  cd <folder>        folder বদলাও (cd .. = উপরে)",
  "  pwd                বর্তমান folder",
  "  cat <file>         file দেখাও",
  "  echo <text>        লেখা ছাপাও",
  "  mkdir <folder>     folder বানাও",
  "  touch <file>       খালি file বানাও",
  "  rm <file>          file মুছো",
  "  clear              screen পরিষ্কার",
  "  python3 <file.py>  Python চালাও",
  "  node <file.js>     JavaScript চালাও",
  "  g++ <file.cpp> -o <out>   তারপর ./<out>",
  "  gcc <file.c> -o <out>     তারপর ./<out>",
  "  help               এই তালিকা",
].join("\r\n");

function startRestricted(socket, workspaceDir, armIdleTimer, onDone) {
  let cwd = workspaceDir;
  let line = "";
  let child = null;
  let history = [];
  let histIdx = -1;
  const out = (t) => socket.emit("terminal:output", t);
  const rel = () => {
    const r = path.relative(workspaceDir, cwd);
    return r ? "~/workspace/" + r.split(path.sep).join("/") : "~/workspace";
  };
  const prompt = () => out(`\r\nuser@web-ide:${rel()}$ `);
  out("স্বাগতম! এটা সীমাবদ্ধ terminal — `help` লিখলে command-এর তালিকা পাবে।");
  prompt();

  const resolveIn = (arg) => {
    if (!arg || path.isAbsolute(arg)) return null;
    const target = path.resolve(cwd, arg);
    if (target !== workspaceDir && !target.startsWith(workspaceDir + path.sep))
      return null;
    return target;
  };

  const runChild = (cmd, args) => {
    child = spawn(cmd, args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: workspaceDir,
        TERM: "xterm-256color",
        LANG: "C.UTF-8",
      },
    });
    let bytes = 0;
    const timer = setTimeout(() => {
      out("\r\n[সময় শেষ — program থামানো হলো]\r\n");
      try {
        child.kill("SIGKILL");
      } catch {}
    }, 15_000);
    const onData = (d) => {
      bytes += d.length;
      if (bytes > 65_536) {
        try {
          child.kill("SIGKILL");
        } catch {}
        return;
      }
      out(d.toString().replace(/\n/g, "\r\n"));
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (e) => {
      clearTimeout(timer);
      out(`\r\nচালানো যায়নি: ${e.message}\r\n`);
      child = null;
      prompt();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (child) {
        child = null;
        if (code) out(`\r\n[exit code ${code}]`);
        prompt();
      }
    });
  };

  const exec = (raw) => {
    const text = raw.trim();
    if (!text) return prompt();
    if (/[;|&><$`\\]/.test(text)) {
      out(
        "\r\nএই চিহ্নগুলো সীমাবদ্ধ terminal-এ চলবে না (; | & > < $ ` \\).\r\n",
      );
      return prompt();
    }
    const parts = text.split(/\s+/);
    const [cmd, ...args] = parts;
    try {
      switch (cmd) {
        case "help":
          out("\r\n" + RESTRICTED_HELP + "\r\n");
          return prompt();
        case "clear":
          out("\x1b[2J\x1b[H");
          return prompt();
        case "pwd":
          out("\r\n" + rel() + "\r\n");
          return prompt();
        case "whoami":
          out("\r\nuser\r\n");
          return prompt();
        case "echo":
          out("\r\n" + args.join(" ") + "\r\n");
          return prompt();
        case "ls": {
          const dir = args[0] ? resolveIn(args[0]) : cwd;
          if (!dir || !fs.existsSync(dir)) {
            out("\r\nfolder পাওয়া যায়নি\r\n");
            return prompt();
          }
          const names = fs
            .readdirSync(dir, { withFileTypes: true })
            .map((e) => (e.isDirectory() ? e.name + "/" : e.name))
            .sort();
          out("\r\n" + (names.join("  ") || "(খালি)") + "\r\n");
          return prompt();
        }
        case "cd": {
          if (!args[0] || args[0] === "~") {
            cwd = workspaceDir;
            return prompt();
          }
          const dir = resolveIn(args[0]);
          if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
            out("\r\nfolder পাওয়া যায়নি\r\n");
            return prompt();
          }
          cwd = dir;
          return prompt();
        }
        case "cat": {
          const f = args[0] && resolveIn(args[0]);
          if (!f || !fs.existsSync(f) || !fs.statSync(f).isFile()) {
            out("\r\nfile পাওয়া যায়নি\r\n");
            return prompt();
          }
          const content = fs.readFileSync(f, "utf8").slice(0, 65_536);
          out("\r\n" + content.replace(/\n/g, "\r\n") + "\r\n");
          return prompt();
        }
        case "mkdir": {
          const d = args[0] && resolveIn(args[0]);
          if (!d) {
            out("\r\nনিজের workspace-এর বাইরে যাওয়া যাবে না\r\n");
            return prompt();
          }
          fs.mkdirSync(d, { recursive: true });
          return prompt();
        }
        case "touch": {
          const f = args[0] && resolveIn(args[0]);
          if (!f) {
            out("\r\nনিজের workspace-এর বাইরে যাওয়া যাবে না\r\n");
            return prompt();
          }
          fs.mkdirSync(path.dirname(f), { recursive: true });
          if (!fs.existsSync(f)) fs.writeFileSync(f, "");
          return prompt();
        }
        case "rm": {
          const f = args.find((a) => !a.startsWith("-"));
          const target = f && resolveIn(f);
          if (!target || target === workspaceDir || !fs.existsSync(target)) {
            out("\r\nfile পাওয়া যায়নি\r\n");
            return prompt();
          }
          fs.rmSync(target, { recursive: false, force: true });
          return prompt();
        }
        case "python3":
        case "python": {
          const f = args[0] && resolveIn(args[0]);
          if (!f || !f.endsWith(".py") || !fs.existsSync(f)) {
            out("\r\nব্যবহার: python3 <file.py>\r\n");
            return prompt();
          }
          return runChild("python3", ["-I", f, ...args.slice(1)]);
        }
        case "node": {
          const f = args[0] && resolveIn(args[0]);
          if (!f || !/\.(js|mjs)$/.test(f) || !fs.existsSync(f)) {
            out("\r\nব্যবহার: node <file.js>\r\n");
            return prompt();
          }
          return runChild("node", [f, ...args.slice(1)]);
        }
        case "g++":
        case "gcc": {
          const src = args[0] && resolveIn(args[0]);
          const oi = args.indexOf("-o");
          const outName = oi >= 0 ? args[oi + 1] : "a.out";
          const outFile = outName && resolveIn(outName);
          if (!src || !fs.existsSync(src) || !outFile) {
            out(`\r\nব্যবহার: ${cmd} <file> -o <out>\r\n`);
            return prompt();
          }
          return runChild(cmd, [src, "-o", outFile]);
        }
        default: {
          if (cmd.startsWith("./")) {
            const bin = resolveIn(cmd.slice(2));
            if (bin && fs.existsSync(bin)) return runChild(bin, args);
            out("\r\nprogram পাওয়া যায়নি — আগে compile করো\r\n");
            return prompt();
          }
          out(
            `\r\n'${cmd}' এই terminal-এ চলবে না। 'help' লিখে তালিকা দেখো।\r\n`,
          );
          return prompt();
        }
      }
    } catch (e) {
      out(`\r\nভুল হয়েছে: ${e.message}\r\n`);
      return prompt();
    }
  };

  const feed = (data) => {
    armIdleTimer();
    for (const ch of data) {
      if (child) {
        if (ch === "\x03") {
          try {
            child.kill("SIGINT");
          } catch {}
          out("^C");
        } else child.stdin.write(ch === "\r" ? "\n" : ch);
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        const raw = line;
        line = "";
        histIdx = -1;
        if (raw.trim()) history.push(raw);
        exec(raw);
      } else if (ch === "\x7f" || ch === "\b") {
        if (line.length) {
          line = line.slice(0, -1);
          out("\b \b");
        }
      } else if (ch === "\x03") {
        line = "";
        out("^C");
        prompt();
      } else if (ch >= " ") {
        line += ch;
        out(ch);
      }
    }
    // Arrow-up/down history arrives as escape sequences in one chunk.
    if (!child && (data === "\x1b[A" || data === "\x1b[B")) {
      if (data === "\x1b[A" && history.length) {
        histIdx =
          histIdx === -1 ? history.length - 1 : Math.max(0, histIdx - 1);
      } else if (data === "\x1b[B" && histIdx !== -1) {
        histIdx = histIdx + 1 >= history.length ? -1 : histIdx + 1;
      } else return;
      out("\r\x1b[K" + `user@web-ide:${rel()}$ `);
      line = histIdx === -1 ? "" : history[histIdx];
      out(line);
    }
  };

  return {
    feed,
    kill() {
      if (child) {
        try {
          child.kill("SIGKILL");
        } catch {}
        child = null;
      }
    },
  };
}

io.on("connection", (socket) => {
  let shell = null;
  let restricted = null;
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
    if (restricted) {
      restricted.kill();
      restricted = null;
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
    if (shell || restricted) return;
    workspaceDir = writeWorkspace(Array.isArray(files) ? files : []);

    const termCols = Math.min(Math.max(cols || 80, 20), 300);
    const termRows = Math.min(Math.max(rows || 24, 5), 100);

    if (ALLOW_LOCAL_SHELL && !socket.data.isOwner) {
      sessionTimer = setTimeout(() => {
        socket.emit(
          "terminal:output",
          "\r\n[terminal closed: session limit]\r\n",
        );
        socket.disconnect(true);
      }, SESSION_LIMIT_MS);
      armIdleTimer();
      socket.emit("terminal:ready");
      restricted = startRestricted(socket, workspaceDir, armIdleTimer);
      return;
    }

    if (ALLOW_LOCAL_SHELL) {
      const localShell =
        process.env.SHELL ||
        (process.platform === "win32" ? "powershell.exe" : "bash");
      shell = pty.spawn(localShell, [], {
        name: "xterm-256color",
        cols: termCols,
        rows: termRows,
        cwd: workspaceDir,
        env: shellEnv(),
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
    if (typeof data !== "string") return;
    if (restricted) {
      restricted.feed(data);
      return;
    }
    if (shell) {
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
    `Terminal server on :${PORT} (${ALLOW_LOCAL_SHELL ? (TERMINAL_OWNER_EMAIL ? "LOCAL SHELL - owner full, others restricted" : "LOCAL SHELL - dev only") : `Docker sandbox ${SANDBOX_IMAGE}`})`,
  );
});
