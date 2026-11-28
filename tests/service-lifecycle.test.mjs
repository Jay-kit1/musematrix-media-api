import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

async function launchService(t, ffmpegAvailable = true) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "muse-lifecycle-"));
  const tools = {
    "yt-dlp": "echo 2026.11.23",
    ffmpeg: ffmpegAvailable ? "echo 'ffmpeg version 7.1'" : "exit 1"
  };
  await Promise.all(Object.entries(tools).map(([name, script]) =>
    writeFile(path.join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 })
  ));
  const child = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      RENDER: "true",
      RENDER_GIT_COMMIT: "test-release",
      YTDLP_PATH: path.join(dir, "yt-dlp"),
      IMAGEIO_FFMPEG_EXE: path.join(dir, "ffmpeg")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const exited = once(child, "close");
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
    await rm(dir, { recursive: true, force: true });
  });

  let output = "";
  function waitForOutput(pattern) {
    return new Promise((resolve, reject) => {
      function check() {
        const match = output.match(pattern);
        if (match) {
          child.stdout.off("data", check);
          resolve(match);
        }
      }
      child.stdout.on("data", check);
      check();
      exited.then(() => {
        child.stdout.off("data", check);
        reject(new Error(`Process exited before ${pattern}: ${output}`));
      }, reject);
    });
  }
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { output += chunk; });
  }
  return { child, exited, waitForOutput, output: () => output };
}

test("a Render release with a broken FFmpeg dependency never opens the HTTP port", { timeout: 10000 }, async (t) => {
  const service = await launchService(t, false);
  const [event, code] = await Promise.race([
    service.exited.then(([exitCode]) => ["exit", exitCode]),
    service.waitForOutput(/running at http/).then(() => ["listen"])
  ]);
  assert.equal(event, "exit");
  assert.equal(code, 1);
  assert.match(service.output(), /Startup failed: FFmpeg/);
});

test("a ready release finishes an in-flight parse after receiving SIGTERM", { timeout: 10000 }, async (t) => {
  const service = await launchService(t);
  const [, port] = await service.waitForOutput(/running at http:\/\/127\.0\.0\.1:(\d+)/);
  const baseUrl = `http://127.0.0.1:${port}`;
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("cache-control"), "no-store");
  const payload = await health.json();
  assert.equal(payload.revision, "test-release");
  assert.equal(payload.extractor, "yt-dlp");
  assert.equal(payload.ffmpeg, "ready");

  const request = http.request(`${baseUrl}/api/parse`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Expect: "100-continue", "Content-Length": 2, Connection: "close" }
  });
  t.after(() => request.destroy());
  const responded = once(request, "response");
  const receivedHeaders = once(request, "continue");
  request.flushHeaders();
  await receivedHeaders;

  service.child.kill("SIGTERM");
  await service.waitForOutput(/draining active HTTP requests/);
  request.end("{}");
  const [response] = await responded;
  assert.equal(response.statusCode, 400);
  const body = [];
  for await (const chunk of response) body.push(chunk);
  assert.match(Buffer.concat(body).toString(), /粘贴一个媒体链接/);
  assert.deepEqual(await service.exited, [0, null]);
});
