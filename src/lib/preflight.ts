import {spawn} from 'node:child_process';
import {getOs} from './platforms.js';
import {ensureYtDlp, findYtDlp, resolveFfmpeg, type BootstrapStatus} from './ytdlp.js';

export type BinaryCheck = {ok: true; version: string} | {ok: false; reason: string};

/**
 * Executa `<bin> <args>` e confirma que o binário existe, tem permissão de execução
 * e responde (saída 0) dentro do tempo limite. Nunca rejeita: devolve o motivo da falha.
 */
export function checkBinary(path: string, args: string[], timeoutMs = 10_000): Promise<BinaryCheck> {
	return new Promise(resolve => {
		let settled = false;
		const done = (result: BinaryCheck) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(path, args, {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
		} catch (error) {
			resolve({ok: false, reason: error instanceof Error ? error.message : String(error)});
			return;
		}

		const timer = setTimeout(() => {
			child.kill();
			done({ok: false, reason: `não respondeu em ${Math.round(timeoutMs / 1000)} s`});
		}, timeoutMs);

		let stdout = '';
		let stderr = '';
		child.stdout?.setEncoding('utf8');
		child.stderr?.setEncoding('utf8');
		child.stdout?.on('data', (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.on('data', (chunk: string) => {
			stderr += chunk;
		});
		child.on('error', (error: NodeJS.ErrnoException) => {
			if (error.code === 'ENOENT') done({ok: false, reason: 'não encontrado'});
			else if (error.code === 'EACCES') done({ok: false, reason: 'sem permissão de execução'});
			else done({ok: false, reason: error.message});
		});
		child.on('close', code => {
			if (code === 0) {
				done({ok: true, version: stdout.trim().split('\n')[0] ?? ''});
				return;
			}
			const detail = stderr.trim().split('\n').pop();
			done({ok: false, reason: detail ? `saiu com código ${code}: ${detail}` : `saiu com código ${code}`});
		});
	});
}

export interface PreflightDeps {
	findYtDlp: typeof findYtDlp;
	ensureYtDlp: typeof ensureYtDlp;
	resolveFfmpeg: typeof resolveFfmpeg;
	check: typeof checkBinary;
}

export type PreflightResult =
	| {ok: true; ytDlp: string; ffmpeg: string}
	| {ok: false; problems: string[]};

const defaultDeps: PreflightDeps = {findYtDlp, ensureYtDlp, resolveFfmpeg, check: checkBinary};

/**
 * Verificação antes de qualquer download: yt-dlp e ffmpeg precisam existir e executar.
 * Ordem de busca mantida do projeto: yt-dlp no PATH → ~/.downtube/bin → download da
 * release oficial (primeira execução); ffmpeg no PATH → ffmpeg-static.
 */
export async function preflight(
	onStatus?: (status: BootstrapStatus) => void,
	deps: PreflightDeps = defaultDeps,
): Promise<PreflightResult> {
	const problems: string[] = [];

	let ytDlp: string | null = null;
	try {
		ytDlp = (await deps.findYtDlp()) ?? (await deps.ensureYtDlp(onStatus));
	} catch (error) {
		problems.push(`yt-dlp: não está no PATH e o download automático falhou (${error instanceof Error ? error.message : String(error)}).`);
	}
	if (ytDlp) {
		const result = await deps.check(ytDlp, ['--version']);
		if (!result.ok) {
			problems.push(`yt-dlp (${ytDlp}): ${result.reason}.`);
			ytDlp = null;
		}
	}

	let ffmpeg = await deps.resolveFfmpeg();
	if (!ffmpeg) {
		problems.push('ffmpeg: não está no PATH e o ffmpeg-static não está disponível.');
	} else {
		const result = await deps.check(ffmpeg, ['-version']);
		if (!result.ok) {
			problems.push(`ffmpeg (${ffmpeg}): ${result.reason}.`);
			ffmpeg = undefined;
		}
	}

	if (problems.length > 0 || !ytDlp || !ffmpeg) return {ok: false, problems};
	return {ok: true, ytDlp, ffmpeg};
}

const INSTALL_HINTS: Record<ReturnType<typeof getOs>, string[]> = {
	linux: ['yt-dlp: python3 -m pip install -U yt-dlp  (ou o pacote da sua distribuição)', 'ffmpeg: sudo apt install ffmpeg  (ou dnf/pacman install ffmpeg)'],
	macos: ['yt-dlp: brew install yt-dlp', 'ffmpeg: brew install ffmpeg'],
	win: ['yt-dlp: winget install yt-dlp.yt-dlp', 'ffmpeg: winget install Gyan.FFmpeg'],
};

/** Mensagem final para o terminal: o que falta e como instalar no sistema atual. */
export function formatPreflightError(problems: string[], os = getOs()): string {
	return [
		'downtube: faltam dependências para baixar vídeos.',
		'',
		...problems.map(problem => `  • ${problem}`),
		'',
		'Como instalar:',
		...INSTALL_HINTS[os].map(hint => `  ${hint}`),
		'',
		'Depois de instalar, abra um terminal novo (para o PATH atualizar) e rode o downtube de novo.',
	].join('\n');
}
