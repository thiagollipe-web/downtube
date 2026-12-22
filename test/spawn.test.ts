import assert from 'node:assert/strict';
import {chmod, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, describe, it} from 'node:test';
import {createLineReader, download, friendlyYtDlpError, probe, type DownloadEvent, type FormatChoice} from '../src/lib/ytdlp.js';

const posix = process.platform !== 'win32';
let dir = '';

/** yt-dlp falso: um script Node que imita a saída do real. */
async function fakeYtDlp(name: string, body: string): Promise<string> {
	const path = join(dir, name);
	await writeFile(path, `#!/usr/bin/env node\n${body}\n`);
	await chmod(path, 0o755);
	return path;
}

before(async () => {
	dir = await mkdtemp(join(tmpdir(), 'downtube-spawn-'));
});
after(async () => {
	await rm(dir, {force: true, recursive: true});
});

describe('createLineReader', () => {
	it('junta linhas cortadas entre chunks e separa \\n, \\r\\n e \\r', () => {
		const lines: string[] = [];
		const reader = createLineReader(line => lines.push(line));
		reader.push('[download]  10.0% of 1MiB\r[downl');
		reader.push('oad]  20.0% of 1MiB\r\nERROR: x\nresto');
		reader.flush();
		assert.deepEqual(lines, ['[download]  10.0% of 1MiB', '[download]  20.0% of 1MiB', 'ERROR: x', 'resto']);
	});
});

describe('friendlyYtDlpError', () => {
	it('link inválido', () => {
		assert.match(friendlyYtDlpError('ERROR: Unsupported URL: https://exemplo.com/x', 1), /Link inválido/);
	});
	it('queda de conexão', () => {
		const stderr = 'ERROR: [youtube] abc: Unable to download webpage: <urlopen error [Errno -3] Temporary failure in name resolution>';
		assert.match(friendlyYtDlpError(stderr, 1), /Falha de conexão/);
	});
	it('vídeo indisponível', () => {
		assert.match(friendlyYtDlpError('ERROR: [youtube] abc: Video unavailable', 1), /indisponível/);
	});
	it('sem padrão conhecido: usa a última linha ERROR', () => {
		assert.equal(friendlyYtDlpError('aviso\nERROR: algo estranho\n', 1), 'algo estranho');
	});
	it('processo morto por sinal', () => {
		assert.match(friendlyYtDlpError('', null, 'SIGKILL'), /sinal SIGKILL/);
	});
});

describe('probe', {skip: !posix && 'scripts de teste usam shebang POSIX'}, () => {
	it('lê JSON com acento quebrado entre chunks', async () => {
		const bin = await fakeYtDlp(
			'probe-ok',
			`const b = Buffer.from(JSON.stringify({title: 'Canção', formats: []}));
process.stdout.write(b.subarray(0, 12)); setTimeout(() => process.stdout.write(b.subarray(12)), 20);`,
		);
		const info = await probe('https://exemplo.com/v', bin);
		assert.equal(info.title, 'Canção');
	});

	it('link inválido vira mensagem amigável', async () => {
		const bin = await fakeYtDlp('probe-url', "console.error('ERROR: Unsupported URL: x'); process.exit(1);");
		await assert.rejects(probe('https://exemplo.com/v', bin), /Link inválido/);
	});

	it('não trava se o site não responde', async () => {
		const bin = await fakeYtDlp('probe-trava', 'setInterval(() => {}, 1000);');
		await assert.rejects(probe('https://exemplo.com/v', bin, undefined, 300), /não respondeu/);
	});

	it('binário inexistente vira erro, sem exceção solta', async () => {
		await assert.rejects(probe('https://exemplo.com/v', join(dir, 'nao-existe')), /Falha ao executar o yt-dlp/);
	});
});

const choice: FormatChoice = {id: '720p', label: '720p', formatId: '22', isAudio: false, height: 720, ext: 'mp4'};

describe('download', {skip: !posix && 'scripts de teste usam shebang POSIX'}, () => {
	it('queda de conexão no meio vira erro amigável', async () => {
		const bin = await fakeYtDlp(
			'dl-rede',
			`console.log('[download] Destination: ' + process.argv.at(-1));
console.log('[download]  42.0% of 10.00MiB at 1.00MiB/s ETA 00:06');
console.error('ERROR: unable to download video data: <urlopen error [Errno 104] Connection reset by peer>');
process.exit(1);`,
		);
		const events: DownloadEvent[] = [];
		await assert.rejects(
			download({ytDlp: bin, probeJson: '{}', choice, outDir: dir, filename: 'v', onEvent: e => events.push(e)}),
			/O download falhou: Falha de conexão/,
		);
		assert.ok(events.some(e => e.type === 'progress' && e.percent === 42));
	});

	it('download parado é encerrado pelo vigia de inatividade', async () => {
		const bin = await fakeYtDlp('dl-parado', "console.log('[download]   1.0% of 10.00MiB'); setInterval(() => {}, 1000);");
		await assert.rejects(
			download({ytDlp: bin, probeJson: '{}', choice, outDir: dir, filename: 'v', onEvent: () => {}, stallMs: 300}),
			/A conexão parou/,
		);
	});

	it('merge silencioso não aciona o vigia', async () => {
		const bin = await fakeYtDlp(
			'dl-merge',
			`console.log('[Merger] Merging formats into "' + process.env.OUT + '"');
setTimeout(() => process.exit(0), 600);`,
		);
		process.env['OUT'] = join(dir, 'v.mp4');
		const result = await download({ytDlp: bin, probeJson: '{}', choice, outDir: dir, filename: 'v', onEvent: () => {}, stallMs: 200});
		assert.equal(result.file, join(dir, 'v.mp4'));
	});

	it('pós-processamento silencioso (FixupM3u8) não aciona o vigia', async () => {
		const bin = await fakeYtDlp(
			'dl-fixup',
			`console.log('[download] 100% of 10.00MiB');
console.log('[FixupM3u8] Fixing MPEG-TS in MP4 container of "x.mp4"');
setTimeout(() => process.exit(0), 600);`,
		);
		await download({ytDlp: bin, probeJson: '{}', choice, outDir: dir, filename: 'v', onEvent: () => {}, stallMs: 200});
	});
});
