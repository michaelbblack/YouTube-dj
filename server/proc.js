'use strict';

const { spawn } = require('child_process');

/**
 * Run a child process without blocking the event loop.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {object} [opts]
 * @param {number} [opts.timeout]        hard limit in ms
 * @param {number} [opts.idleTimeout]    kill if no output for this many ms
 * @param {(line: string) => void} [opts.onStdoutLine]
 * @param {(line: string) => void} [opts.onStderrLine]
 * @param {boolean} [opts.collectStdout=true]  set false when stdout is binary/large and handled via onStdoutData
 * @param {(chunk: Buffer) => void} [opts.onStdoutData]
 * @param {number} [opts.maxStdout]      cap collected stdout (bytes)
 * @returns {Promise<{code: number|null, signal: string|null, stdout: string, stderr: string, timedOut: boolean, error: Error|null}>}
 */
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const collect = opts.collectStdout !== false;
    const maxStdout = opts.maxStdout || 64 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let timedOut = false;
    let settled = false;
    let hardTimer = null;
    let idleTimer = null;
    let child;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(idleTimer);
      resolve(result);
    };

    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: opts.env || process.env, cwd: opts.cwd });
    } catch (error) {
      return finish({ code: null, signal: null, stdout, stderr, timedOut, error });
    }

    const kill = () => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    };
    const touch = () => {
      if (!opts.idleTimeout) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(kill, opts.idleTimeout);
    };
    if (opts.timeout) hardTimer = setTimeout(kill, opts.timeout);
    touch();

    const lineSplitter = (onLine) => {
      let pending = '';
      return (text) => {
        pending += text;
        // yt-dlp separates progress updates with \r when not using --newline
        const parts = pending.split(/\r?\n|\r/);
        pending = parts.pop();
        for (const line of parts) if (line) onLine(line);
      };
    };
    const outLines = opts.onStdoutLine ? lineSplitter(opts.onStdoutLine) : null;
    const errLines = opts.onStderrLine ? lineSplitter(opts.onStderrLine) : null;

    child.stdout.on('data', (chunk) => {
      touch();
      if (opts.onStdoutData) opts.onStdoutData(chunk);
      if (collect || outLines) {
        const text = chunk.toString();
        if (collect && stdoutBytes < maxStdout) { stdout += text; stdoutBytes += chunk.length; }
        if (outLines) outLines(text);
      }
    });
    child.stderr.on('data', (chunk) => {
      touch();
      const text = chunk.toString();
      if (stderr.length < 256 * 1024) stderr += text;
      if (errLines) errLines(text);
    });
    child.on('error', (error) => finish({ code: null, signal: null, stdout, stderr, timedOut, error }));
    child.on('close', (code, signal) => finish({ code, signal, stdout, stderr, timedOut, error: null }));
  });
}

module.exports = { run };
