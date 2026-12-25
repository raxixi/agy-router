import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const TRY_CF_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const CANDIDATE_BINS = [
  process.env.PREFIX ? path.join(process.env.PREFIX, "bin", "cloudflared") : "",
  "/usr/local/bin/cloudflared",
  "/opt/homebrew/bin/cloudflared",
  "/usr/bin/cloudflared",
  process.platform === "win32" ? "cloudflared.exe" : "cloudflared",
].filter(Boolean);

function safeTunnelEnv() {
  const keep = ["PATH", "HOME", "USER", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "PREFIX", "LANG"];
  const env = {};
  for (const k of keep) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return env;
}

function findCloudflaredBin() {
  for (const bin of CANDIDATE_BINS) {
    if (bin === "cloudflared") return bin;
    try {
      if (fs.existsSync(bin)) return bin;
    } catch {}
  }
  return "";
}

export function createQuickTunnelManager({ port, host = "127.0.0.1", bin = "" } = {}) {
  const targetPort = Number(port) || 8094;
  const targetHost = String(host || "127.0.0.1").trim() === "0.0.0.0" ? "127.0.0.1" : String(host || "127.0.0.1").trim();
  const targetUrl = `http://${targetHost}:${targetPort}`;
  const binary = bin || findCloudflaredBin();

  let child = null;
  let starting = false;
  let url = "";
  let startedAt = null;
  let error = "";
  let tailLog = "";

  function getStatus() {
    return {
      ok: true,
      available: Boolean(binary),
      binary: binary || null,
      running: Boolean(child && !child.killed && url),
      starting: Boolean(starting),
      url: url || "",
      targetUrl,
      startedAt,
      error: error || "",
    };
  }

  function stop() {
    const proc = child;
    child = null;
    starting = false;
    url = "";
    startedAt = null;
    error = "";
    if (proc && !proc.killed) {
      try { proc.kill("SIGTERM"); } catch {}
      const killTimer = setTimeout(() => {
        try { if (!proc.killed) proc.kill("SIGKILL"); } catch {}
      }, 2500);
      if (typeof killTimer.unref === "function") killTimer.unref();
    }
    return getStatus();
  }

  function start({ timeoutMs = 25000 } = {}) {
    if (child && !child.killed && url) {
      return Promise.resolve(getStatus());
    }
    if (starting) {
      return new Promise((resolve) => {
        const fallbackTimer = setTimeout(() => {
          clearInterval(wait);
          resolve(getStatus());
        }, Math.max(2000, timeoutMs));
        const wait = setInterval(() => {
          if (!starting) {
            clearInterval(wait);
            clearTimeout(fallbackTimer);
            resolve(getStatus());
          }
        }, 200);
      });
    }
    if (!binary) {
      error = "Binary cloudflared tidak ditemukan di server.";
      return Promise.resolve({ ...getStatus(), ok: false });
    }

    stop();
    starting = true;
    error = "";
    tailLog = "";

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        starting = false;
        clearTimeout(timer);
        resolve(getStatus());
      };

      let proc;
      try {
        proc = spawn(
          binary,
          ["tunnel", "--no-autoupdate", "--url", targetUrl],
          { stdio: ["ignore", "pipe", "pipe"], env: safeTunnelEnv() },
        );
      } catch (err) {
        error = `Gagal menjalankan cloudflared: ${err.message}`;
        done();
        return;
      }

      child = proc;

      const timer = setTimeout(() => {
        if (!url) {
          error = "Timeout menunggu URL trycloudflare.com.";
          if (child === proc && !proc.killed) {
            try { proc.kill("SIGTERM"); } catch {}
            child = null;
          }
        }
        done();
      }, timeoutMs);

      const onChunk = (buf) => {
        const chunk = buf.toString("utf8");
        tailLog = (tailLog + chunk).slice(-3000);
        if (!url) {
          const m = tailLog.match(TRY_CF_RE);
          if (m) {
            url = m[0];
            startedAt = new Date().toISOString();
            error = "";
            done();
          }
        }
      };

      proc.stdout.on("data", onChunk);
      proc.stderr.on("data", onChunk);
      proc.on("error", (err) => {
        error = `Error cloudflared: ${err.message}`;
        if (child === proc) child = null;
        done();
      });
      proc.on("close", (code, sig) => {
        if (child === proc) child = null;
        if (!url && !error) {
          error = `cloudflared berhenti (code ${code ?? sig ?? "?"}).`;
        }
        url = "";
        startedAt = null;
        done();
      });
    });
  }

  return {
    getStatus,
    start,
    stop,
  };
}
