import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { supportsCotProgressTranslation, translateCotProgress } from '../src/services/cot-progress-zh.js';

const temps: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function makeExecutable(dir: string, name: string, script: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${script}\n`, 'utf8');
  chmodSync(file, 0o755);
  return file;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('cot-progress-zh', () => {
  it('declares supported CLIs explicitly', () => {
    expect(supportsCotProgressTranslation('antigravity')).toBe(true);
    expect(supportsCotProgressTranslation('claude-code')).toBe(true);
    expect(supportsCotProgressTranslation('codex')).toBe(false);
    expect(supportsCotProgressTranslation(undefined)).toBe(false);
  });

  it('runs claude-code in isolated CLAUDE_CONFIG_DIR stripping hooks while keeping provider env', async () => {
    const dir = makeTempDir('cot-claude-test-');
    const sourceClaudeDir = join(dir, 'live-claude');
    const inspectOut = join(dir, 'captured.json');
    mkdirSync(sourceClaudeDir, { recursive: true });
    writeFileSync(join(sourceClaudeDir, 'settings.json'), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '*', hooks: [] }] },
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:18322' },
    }), 'utf8');
    writeFileSync(join(sourceClaudeDir, '.credentials.json'), '{"oauth":"dummy"}', 'utf8');

    const fakeClaude = makeExecutable(dir, 'fake-claude', `
      const fs = require('node:fs');
      const path = require('node:path');
      const cfgDir = process.env.CLAUDE_CONFIG_DIR;
      const settings = JSON.parse(fs.readFileSync(path.join(cfgDir, 'settings.json'), 'utf8'));
      const hasCreds = fs.existsSync(path.join(cfgDir, '.credentials.json'));
      fs.writeFileSync(${JSON.stringify(inspectOut)}, JSON.stringify({
        argv: process.argv.slice(2),
        settings,
        hasCreds,
        disableTraffic: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
      }));
      process.stdout.write(JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        permission_denials: [],
        structured_output: { progress: '大探长确认修复已生效，正准备保持沉默。' },
      }));
    `);

    const controller = new AbortController();
    const text = await translateCotProgress('claude-code', ['Checking the regression status now.'], {
      executable: fakeClaude,
      model: 'deepseek-v4.1-flash-1214',
      cliConfigDir: sourceClaudeDir,
      signal: controller.signal,
    });
    expect(text).toBe('大探长确认修复已生效，正准备保持沉默。');

    const captured = JSON.parse(readFileSync(inspectOut, 'utf8'));
    expect(captured.argv).toEqual(expect.arrayContaining([
      '--print', '--tools', '', '--safe-mode', '--no-session-persistence', '--model', 'deepseek-v4.1-flash-1214',
    ]));
    expect(captured.settings).toEqual({
      disableAllHooks: true,
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:18322' },
    });
    expect(captured.settings.hooks).toBeUndefined();
    expect(captured.hasCreds).toBe(true);
    expect(captured.disableTraffic).toBe('1');
  });

  it('rejects claude-code responses with permission denials or pure English output', async () => {
    const dir = makeTempDir('cot-claude-reject-');
    const badDenied = makeExecutable(dir, 'bad-denied', `
      process.stdout.write(JSON.stringify({
        type: 'result', subtype: 'success', is_error: false,
        permission_denials: [{ tool: 'Bash' }],
        structured_output: { progress: '正在检查。' },
      }));
    `);
    const badEnglish = makeExecutable(dir, 'bad-english', `
      process.stdout.write(JSON.stringify({
        type: 'result', subtype: 'success', is_error: false,
        permission_denials: [],
        structured_output: { progress: 'Checking the layout and character design right now.' },
      }));
    `);
    const c = new AbortController();
    expect(await translateCotProgress('claude-code', ['Hello world testing here.'], { executable: badDenied, signal: c.signal })).toBeUndefined();
    expect(await translateCotProgress('claude-code', ['Hello world testing here.'], { executable: badEnglish, signal: c.signal })).toBeUndefined();
  });

  it('allows multiple bots to translate concurrently up to the bounded pool cap', async () => {
    const dir = makeTempDir('cot-concurrent-');
    const slowClaude = makeExecutable(dir, 'slow-claude', `
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          type: 'result', subtype: 'success', is_error: false, permission_denials: [],
          structured_output: { progress: '正在并行检查任务进度。' },
        }));
      }, 80);
    `);

    const c = new AbortController();
    const p1 = translateCotProgress('claude-code', ['Bot one checking status now.'], { executable: slowClaude, signal: c.signal });
    const p2 = translateCotProgress('claude-code', ['Bot two checking status now.'], { executable: slowClaude, signal: c.signal });
    const p3 = translateCotProgress('claude-code', ['Bot three checking status now.'], { executable: slowClaude, signal: c.signal });
    const p4 = translateCotProgress('claude-code', ['Bot four checking status now.'], { executable: slowClaude, signal: c.signal });
    const p5 = translateCotProgress('claude-code', ['Bot five exceeds pool cap.'], { executable: slowClaude, signal: c.signal });

    expect(p1).toBeDefined();
    expect(p2).toBeDefined();
    expect(p3).toBeDefined();
    expect(p4).toBeDefined();
    expect(p5).toBeUndefined();

    const results = await Promise.all([p1, p2, p3, p4]);
    expect(results).toEqual([
      '正在并行检查任务进度。',
      '正在并行检查任务进度。',
      '正在并行检查任务进度。',
      '正在并行检查任务进度。',
    ]);
  });

  it('runs antigravity even without legacy oauth token file and cleans up its temp directory', async () => {
    const dir = makeTempDir('cot-agy-test-');
    const tempHomeCapture = join(dir, 'agy-home.txt');
    const fakeAgy = makeExecutable(dir, 'fake-agy', `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(tempHomeCapture)}, process.env.HOME || '');
      process.stdout.write([
        JSON.stringify({ event: 'init', init: { permission_mode: 'strict' } }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response' } }),
        JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: { progress: '正在检查排期与文档。' } } }),
      ].join('\\n'));
    `);

    const c = new AbortController();
    const result = await translateCotProgress('antigravity', ['Checking the schedule and docs.'], {
      executable: fakeAgy,
      model: 'gemini-4-neon-low',
      signal: c.signal,
    });
    expect(result).toBe('正在检查排期与文档。');
    const usedHome = readFileSync(tempHomeCapture, 'utf8');
    expect(usedHome).toContain('botmux-agy-progress-');
    expect(existsSync(usedHome)).toBe(false);
  });
});
