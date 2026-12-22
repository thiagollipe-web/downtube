import assert from 'node:assert/strict';
import {chmod, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, describe, it} from 'node:test';
import {checkBinary, formatPreflightError, preflight, type PreflightDeps} from '../src/lib/preflight.js';

const posix = process.platform !== 'win32';
let dir = '';

async function fakeBin(name: string, body: string): Promise<string> {
	const path = join(dir, name);
	await writeFile(path, `#!/usr/bin/env node\n${body}\n`);
	await chmod(path, 0o755);
	return path;
}

before(async () => {
	dir = await mkdtemp(join(tmpdir(), 'downtube-preflight-'));
});
after(async () => {
	await rm(dir, {force: true, recursive: true});
});

describe('checkBinary', {skip: !posix && 'scripts de teste usam shebang POSIX'}, () => {
	it('aceita binário que responde com código 0', async () => {
		const bin = await fakeBin('ok', "console.log('2026.11.01');");
		assert.deepEqual(await checkBinary(bin, ['--version']), {ok: true, version: '2026.11.01'});
	});

	it('explica quando o binário não existe', async () => {
		assert.deepEqual(await checkBinary(join(dir, 'nao-existe'), ['--version']), {ok: false, reason: 'não encontrado'});
	});

	it('explica quando falta permissão de execução', async () => {
		const path = join(dir, 'sem-x');
		await writeFile(path, '#!/bin/sh\necho 1\n');
		await chmod(path, 0o644);
		assert.deepEqual(await checkBinary(path, ['--version']), {ok: false, reason: 'sem permissão de execução'});
	});

	it('repassa a última linha do stderr quando sai com erro', async () => {
		const bin = await fakeBin('falha', "console.error('libfoo.so: not found'); process.exit(127);");
		const result = await checkBinary(bin, ['-version']);
		assert.equal(result.ok, false);
		assert.match(!result.ok ? result.reason : '', /código 127: libfoo\.so: not found/);
	});

	it('não trava com binário que não responde', async () => {
		const bin = await fakeBin('trava', 'setInterval(() => {}, 1000);');
		const result = await checkBinary(bin, ['--version'], 300);
		assert.equal(result.ok, false);
		assert.match(!result.ok ? result.reason : '', /não respondeu/);
	});
});

function deps(overrides: Partial<PreflightDeps>): PreflightDeps {
	return {
		findYtDlp: async () => '/bin/yt-dlp',
		ensureYtDlp: async () => {
			throw new Error('não deveria baixar');
		},
		resolveFfmpeg: async () => '/bin/ffmpeg',
		check: async () => ({ok: true, version: 'x'}),
		...overrides,
	};
}

describe('preflight', () => {
	it('devolve os caminhos quando os dois binários respondem', async () => {
		assert.deepEqual(await preflight(undefined, deps({})), {ok: true, ytDlp: '/bin/yt-dlp', ffmpeg: '/bin/ffmpeg'});
	});

	it('tenta o download do yt-dlp só quando ele não está instalado', async () => {
		const status: string[] = [];
		const result = await preflight(
			s => status.push(s),
			deps({
				findYtDlp: async () => null,
				ensureYtDlp: async onStatus => {
					onStatus?.('downloading');
					return '/home/u/.downtube/bin/yt-dlp';
				},
			}),
		);
		assert.deepEqual(result, {ok: true, ytDlp: '/home/u/.downtube/bin/yt-dlp', ffmpeg: '/bin/ffmpeg'});
		assert.deepEqual(status, ['downloading']);
	});

	it('junta todos os problemas em vez de parar no primeiro', async () => {
		const result = await preflight(
			undefined,
			deps({
				findYtDlp: async () => null,
				ensureYtDlp: async () => {
					throw new Error('HTTP 503');
				},
				resolveFfmpeg: async () => undefined,
			}),
		);
		assert.equal(result.ok, false);
		const problems = !result.ok ? result.problems : [];
		assert.equal(problems.length, 2);
		assert.match(problems[0]!, /yt-dlp.*HTTP 503/);
		assert.match(problems[1]!, /ffmpeg/);
	});

	it('reprova binário encontrado que não executa', async () => {
		const result = await preflight(
			undefined,
			deps({check: async bin => (bin.endsWith('ffmpeg') ? {ok: false, reason: 'sem permissão de execução'} : {ok: true, version: 'x'})}),
		);
		assert.deepEqual(result, {ok: false, problems: ['ffmpeg (/bin/ffmpeg): sem permissão de execução.']});
	});
});

describe('formatPreflightError', () => {
	it('lista os problemas e o comando de instalação do sistema', () => {
		const text = formatPreflightError(['ffmpeg: não está no PATH.'], 'macos');
		assert.match(text, /• ffmpeg: não está no PATH\./);
		assert.match(text, /brew install ffmpeg/);
	});
});
