/**
 * CodeBuddy IOA OAuth 独立登录脚本
 * @description 不依赖 OpenCode 宿主与任何大模型：生成 state -> 打开浏览器 -> 轮询令牌 -> 原子写回 auth.json。
 *              页面上的微信扫码与"选择登录账号"两步必须由用户完成，脚本只负责其余全部环节。
 * @author DeepSeek-V4.1-Flash
 * @date 2026-11-21
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

/** CodeBuddy 国内版网关 */
const SERVER_URL = "https://copilot.tencent.com";

/** 登录态与令牌接口共用的一组免鉴权头 */
const NO_AUTH_HEADERS = {
	Accept: "application/json",
	"X-No-Authorization": "true",
	"X-No-User-Id": "true",
	"X-No-Enterprise-Id": "true",
	"X-No-Department-Info": "true",
};

/** 仍在登录中的业务码 */
const CODE_LOGIN_PENDING = 11217;

/** 默认等待用户完成登录的时长 */
const DEFAULT_TIMEOUT_SEC = 300;

/** 轮询间隔 */
const POLL_INTERVAL_MS = 3000;

/** 模型发现请求头 (与插件保持一致，用于登录后自检) */
const DISCOVERY_HEADERS = {
	Accept: "application/json, text/plain, */*",
	"X-Agent-Intent": "craft",
	"X-IDE-Type": "CodeBuddyIDE",
	"X-IDE-Name": "CodeBuddyIDE",
	"X-IDE-Version": "4.12.4",
	"X-Product-Version": "4.12.4",
	"X-Env-ID": "production",
	"X-Domain": "www.codebuddy.cn",
	"X-Product": "SaaS",
	"User-Agent": "CodeBuddyIDE/4.12.4 CodeBuddy/4.12.4",
};

/**
 * 打印帮助
 * @return {void}
 */
function printHelp() {
	console.log(
		[
			"CodeBuddy IOA OAuth 独立登录 (无需 OpenCode，无需大模型)",
			"",
			"用法:",
			"    node scripts/codebuddy-login.mjs [options]",
			"",
			"选项:",
			"    -h, --help            显示本帮助",
			"    --timeout <秒>        等待用户在浏览器完成登录的时长，默认 300",
			"    --no-open             不自动打开浏览器，只打印登录链接",
			"    --dry-run             只申请 state 并打印链接，不打开浏览器也不轮询",
			"    --file <路径>         指定 auth.json 路径，默认 ~/.local/share/opencode/auth.json",
			"",
			"退出码:",
			"    0 登录成功并已写入凭据",
			"    1 参数 / 网络 / 写盘错误",
			"    2 等待超时",
			"    3 服务端返回终止错误 (如 state 失效)",
			"",
		].join("\n"),
	);
}

/**
 * 解析命令行参数
 * @param {String[]} argv 原始参数
 * @return {Object} 解析结果
 */
function parseArgs(argv) {
	const options = {
		help: false,
		timeoutSec: DEFAULT_TIMEOUT_SEC,
		openBrowser: true,
		dryRun: false,
		authFile: path.join(os.homedir(), ".local", "share", "opencode", "auth.json"),
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		// STEP 逐项解析
		if ((arg === "-h") || (arg === "--help")) { options.help = true; }
		else if (arg === "--no-open") { options.openBrowser = false; }
		else if (arg === "--dry-run") { options.dryRun = true; }
		else if (arg === "--timeout") {
			options.timeoutSec = Number(argv[++i]);
		}
		else if (arg === "--file") {
			options.authFile = argv[++i];
		}
		else { throw new Error(`未知参数: ${arg}`); }
	}
	
	if ((! Number.isFinite(options.timeoutSec)) || (options.timeoutSec <= 0)) {
		throw new Error("--timeout 必须是正整数");
	}
	if ((! options.authFile) || (typeof options.authFile !== "string")) {
		throw new Error("--file 需要一个路径");
	}
	return options;
	
}

/**
 * 睡眠指定毫秒
 * @param {Number} ms 毫秒
 * @return {Promise<void>}
 */
function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 申请登录 state 与登录链接
 * @return {Promise<Object>} 形如 { state, url }
 */
async function requestAuthState() {
	const response = await fetch(
		`${SERVER_URL}/v2/plugin/auth/state?platform=VSCode&ioa=1`,
		{
			method: "POST",
			headers: { ...NO_AUTH_HEADERS, "Content-Type": "application/json" },
			body: "",
		},
	);
	const body = await response.json();
	if ((body.code !== 0) || (! body.data?.state)) {
		throw new Error(`申请 state 失败: HTTP ${response.status} code=${body.code} msg=${body.msg || ""}`);
	}
	return {
		state: body.data.state,
		url: body.data.authUrl || `${SERVER_URL}/login?platform=VSCode&state=${body.data.state}&ioa=1`,
	};
}

/**
 * 在用户默认浏览器里打开链接 (不经过 shell 解析，避免 & 被截断)
 * @param {String} url 登录链接
 * @return {void}
 */
function openInBrowser(url) {
	let command = "";
	let args = [];
	// STEP 按平台选择启动方式
	if (process.platform === "win32") {
		// WARN 不能用 cmd /c start：cmd 会把 URL 里的 & 当命令分隔符
		command = "rundll32.exe";
		args = ["url.dll,FileProtocolHandler", url];
	} else if (process.platform === "darwin") {
		command = "open";
		args = [url];
	} else {
		command = "xdg-open";
		args = [url];
	}
	
	const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
	child.on("error", () => {});
	child.unref();
}

/**
 * 把登录链接落盘，便于用户复制
 * @param {String} url 登录链接
 * @return {String} 文件路径 (失败返回空串)
 */
function writeLoginUrlFile(url) {
	try {
		const target = path.join(os.homedir(), ".local", "share", "opencode", "codebuddy-login-url.txt");
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, `${url}\n`, "utf8");
		return target;
	} catch {
		return "";
	}
}

/**
 * 原子写回 auth.json (保留其它 provider)
 * @param {String} authFile auth.json 路径
 * @param {Object} tokens 令牌对象
 * @return {Number} 到期时间戳
 */
function persistCredential(authFile, tokens) {
	let root = {};
	// STEP 读取既有凭据 (文件可能不存在)
	try {
		root = JSON.parse(fs.readFileSync(authFile, "utf8"));
	} catch {
		root = {};
	}
	
	// STEP 备份旧文件
	try {
		if (fs.existsSync(authFile)) {
			fs.copyFileSync(authFile, `${authFile}.bak-${Date.now()}`);
		}
	} catch {
		/* 备份失败不影响写入 */
	}
	
	// STEP 合并并原子替换
	const expires = Date.now() + (Number(tokens.expiresIn) || 0) * 1000;
	root.codebuddy = {
		type: "oauth",
		access: tokens.accessToken,
		refresh: tokens.refreshToken || "",
		expires,
	};
	fs.mkdirSync(path.dirname(authFile), { recursive: true });
	const tmp = `${authFile}.login.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(root, null, 2)}\n`, "utf8");
	fs.renameSync(tmp, authFile);
	return expires;
	
}

/**
 * 用新令牌做一次模型发现自检
 * @param {String} accessToken 访问令牌
 * @return {Promise<Object>} 形如 { http, code, models }
 */
async function discoverModels(accessToken) {
	const response = await fetch(`${SERVER_URL}/v3/config`, {
		headers: { ...DISCOVERY_HEADERS, Authorization: `Bearer ${accessToken}` },
	});
	const body = await response.json();
	const agents = Array.isArray(body.data?.agents) ? body.data.agents : [];
	const craft = agents.find((item) => item?.name === "craft");
	return {
		http: response.status,
		code: body.code,
		models: Array.isArray(craft?.models) ? craft.models.length : 0,
	};
}

/**
 * 主流程
 * @return {Promise<Number>} 退出码
 */
async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		printHelp();
		return 0;
	}
	
	// STEP 申请 state 与链接
	const authState = await requestAuthState();
	const urlFile = writeLoginUrlFile(authState.url);
	console.log(`[login] 登录链接: ${authState.url}`);
	if (urlFile) { console.log(`[login] 链接已写入: ${urlFile}`); }
	if (options.dryRun) {
		console.log("[login] dry-run，未打开浏览器也未轮询");
		return 0;
	}
	
	// STEP 打开浏览器并等待用户完成扫码 / 选号
	if (options.openBrowser) { openInBrowser(authState.url); }
	console.log(`[login] 请在浏览器完成微信扫码与"选择登录账号"，最多等待 ${options.timeoutSec} 秒`);
	
	const deadline = Date.now() + (options.timeoutSec * 1000);
	while (Date.now() < deadline) {
		await sleep(POLL_INTERVAL_MS);
		let body = null;
		// STEP 轮询令牌
		try {
			const response = await fetch(
				`${SERVER_URL}/v2/plugin/auth/token?state=${authState.state}`,
				{ headers: NO_AUTH_HEADERS },
			);
			body = await response.json();
		} catch (error) {
			console.log(`[login] 轮询失败，继续等待: ${String(error)}`);
			continue;
		}
		if (body.code === CODE_LOGIN_PENDING) { continue; }
		if ((body.code !== 0) || (! body.data?.accessToken)) {
			console.log(`[login] 服务端终止: code=${body.code} msg=${body.msg || ""}`);
			return 3;
		}
		
		// STEP 落盘并自检
		const expires = persistCredential(options.authFile, body.data);
		console.log(
			`[login] 已写入 ${options.authFile} (access=${body.data.accessToken.length}B, 到期 ${new Date(expires).toISOString()})`,
		);
		try {
			const discovery = await discoverModels(body.data.accessToken);
			console.log(`[login] 模型自检: HTTP ${discovery.http} code=${discovery.code} craft 模型 ${discovery.models} 个`);
		} catch (error) {
			console.log(`[login] 模型自检失败 (不影响凭据): ${String(error)}`);
		}
		console.log("[login] 完成。使用 OpenCode 时请重启进程以加载新凭据");
		return 0;
	}
	
	console.log("[login] 等待登录超时");
	return 2;
	
}

main()
	.then((code) => process.exit(code))
	.catch((error) => {
		console.error(`[login] 失败: ${String(error)}`);
		process.exit(1);
	});
