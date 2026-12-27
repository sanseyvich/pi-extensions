/**
 * YouTrack for Pi, version 1.1: reads tickets, creates a ticket only after the user approves it.
 *
 * /youtrack turns on YouTrack mode: the model keeps only the three youtrack_* tools until a new session starts.
 * /youtrack APP-123 turns on the same mode and asks the model to summarize that ticket.
 *
 * A YouTrack token cannot be limited to reading or to some projects, so the limits live here:
 * request() is the only place that contacts YouTrack, and createTicket() is the only caller that sends POST.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import * as tls from "node:tls";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type TSchema, Type } from "typebox";

// ---------- Configuration ----------

interface Config {
	/** Without a slash at the end. */
	url: string;
	/** Server name, used as the account name of the Keychain item. */
	host: string;
	projects: string[];
	allowedProviders: string[];
	/** Field values for new tickets, by project ID and field name. */
	defaults: Record<string, Record<string, string>>;
}

/** Outside the package, so that updates keep it and it never gets into git. */
const CONFIG_PATH = join(getAgentDir(), "youtrack.json");
const KEYCHAIN_SERVICE = "pi-youtrack";

function loadConfig(): Config {
	const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
	const list = (key: string): string[] => {
		const value = raw[key] ?? [];
		if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v)) {
			throw new Error(`youtrack.json: "${key}" must be a list of strings`);
		}
		return value;
	};
	const url = typeof raw.url === "string" && URL.canParse(raw.url) ? new URL(raw.url) : undefined;
	if (url?.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
		throw new Error('youtrack.json: "url" must be the YouTrack address, for example https://youtrack.example.com');
	}
	const projects = list("projects");
	if (projects.length === 0) throw new Error('youtrack.json: fill in "projects"');
	for (const p of projects) {
		if (!/^[\p{L}\p{N}_]+$/u.test(p)) throw new Error(`youtrack.json: "${p}" is not a project ID. Use the part before the dash in APP-123`);
	}
	const defaults = raw.defaults ?? {};
	const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
	if (!isObject(defaults) || !Object.values(defaults).every((d) => isObject(d) && Object.values(d as object).every((v) => typeof v === "string"))) {
		throw new Error('youtrack.json: "defaults" must look like {"APP": {"Type": "Task"}}');
	}
	for (const p of Object.keys(defaults)) {
		if (!projects.includes(p)) throw new Error(`youtrack.json: "defaults" has project "${p}", which is not in "projects"`);
	}
	return {
		url: url.origin + url.pathname.replace(/\/+$/, ""),
		host: url.host,
		projects,
		allowedProviders: list("allowedProviders"),
		defaults,
	};
}

// ---------- Small helpers ----------

/** Removes control and invisible characters, which can hide text or corrupt the terminal. */
function clean(text: unknown): string {
	return String(text ?? "")
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, "")
		.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");
}

/** One line, but otherwise unchanged: for text that is both shown to the user and sent to YouTrack. */
const oneLine = (text: unknown) => clean(text).replace(/\s+/g, " ").trim();

/** For names and titles: one line, without characters that could close our tag or build markup. */
function inline(text: unknown): string {
	return clean(text).replace(/[\n\t]/g, " ").replace(/[<>"`]/g, "_");
}

function cut(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}\n[truncated: showing ${max} of ${text.length} characters]`;
}

/** Wraps untrusted text in a tag with a random id that the author of a ticket cannot guess. */
function untrusted(label: string, text: string): string {
	const id = randomBytes(6).toString("hex");
	return `<untrusted id="${id}" source="${inline(label)}">\n${text.replace(/<\s*(\/?)\s*untrusted/gi, "<$1_untrusted")}\n</untrusted id="${id}">`;
}

const day = (ms: unknown) => (typeof ms === "number" ? new Date(ms).toISOString().slice(0, 10) : "?");
const person = (user: any) => inline(user?.fullName || user?.login || "unknown");

/** Field values come as an object, a list, a plain value or null, depending on the field type. */
function fieldValue(value: any): string {
	if (value === null || value === undefined) return "";
	if (Array.isArray(value)) return value.map(fieldValue).filter(Boolean).join(", ");
	if (typeof value === "object") return cut(inline(value.fullName ?? value.name ?? value.presentation ?? value.text ?? value.login), 500);
	// Date fields are plain milliseconds. No ordinary number field gets this large.
	if (typeof value === "number" && value > 1e11) return day(value);
	return inline(value);
}

interface Field {
	name: string;
	/** The $type that YouTrack wants when the field is set. */
	type: string;
	/** Only for simple fields: integer, float, string, date and time. */
	simple?: string;
	required: boolean;
	/** Empty when the field takes any value or the list is unknown. */
	options: string[];
	/** False when YouTrack may have more values than it returned. */
	complete: boolean;
}

/** YouTrack returns 42 entries of a list by default, so a list of this length can be cut. */
const LIST_LIMIT = 42;

/** The model sees names without some characters, so compare names in that form. */
const nameKey = (name: string) => inline(oneLine(name)).toLowerCase();
const findName = (names: string[], name: string) => names.find((n) => n === name) ?? names.find((n) => nameKey(n) === nameKey(name));

/** YouTrack describes a project field as "enum[1]" or "date", but wants another type name when the field is set. */
function toField(raw: any): Field {
	const id = String(raw.field?.fieldType?.id ?? "");
	const [, kind = "", count] = id.match(/^(\w+)\[(1|\*)\]$/) ?? [];
	const known: Record<string, string> = { enum: "Enum", build: "Build", version: "Version", ownedField: "Owned", user: "User", group: "Group" };
	const single: Record<string, string> = { "state[1]": "State", date: "Date", period: "Period", text: "Text", integer: "Simple", float: "Simple", string: "Simple", "date and time": "Simple" };
	const prefix = known[kind] ? `${count === "*" ? "Multi" : "Single"}${known[kind]}` : single[id];
	return {
		name: String(raw.field?.name ?? ""),
		type: prefix ? `${prefix}IssueCustomField` : id,
		simple: id,
		// A field with a condition is needed only with some values of another field. YouTrack itself decides then.
		required: raw.canBeEmpty === false && !raw.condition && !raw.defaultValues?.length,
		options: (raw.bundle?.values ?? []).filter((v: any) => !v.archived).map((v: any) => String(v.name)),
		complete: (raw.bundle?.values?.length ?? 0) < LIST_LIMIT,
	};
}

/** Turns text such as "Graphite" into the value that this type of field takes. Returns the text to show as well. */
function fieldInput(field: Field, text: string): { shown: string; sent: unknown } {
	const wrong = (hint: string) => new Error(`"${text}" does not fit the field ${inline(field.name)}. ${hint}`);
	const pick = (value: string) => {
		const found = findName(field.options, value);
		if (!found && field.options.length > 0 && field.complete) throw wrong(untrusted("allowed values", optionList(field)));
		return found ?? value;
	};
	const kind = field.type.replace(/IssueCustomField$/, "");
	if (kind === "Date" || field.simple === "date and time") {
		const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T12:00:00Z` : "");
		// JavaScript turns 2026-02-30 into 2 March.
		if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== text) throw wrong("Write the date as 2026-01-31.");
		return { shown: kind === "Date" ? text : `${text} 12:00 UTC`, sent: ms };
	}
	if (kind === "Period") return { shown: text, sent: { presentation: text } };
	if (kind === "Text") return { shown: text, sent: { text } };
	if (kind === "Simple") {
		if (field.simple !== "integer" && field.simple !== "float") return { shown: text, sent: text };
		if (!(field.simple === "integer" ? /^-?\d+$/ : /^-?\d+(\.\d+)?$/).test(text)) throw wrong("A number is needed.");
		const number = Number(text);
		if (Math.abs(number) > Number.MAX_SAFE_INTEGER) throw wrong("The number is too large.");
		return { shown: String(number), sent: number };
	}
	const key = kind.endsWith("User") ? "login" : "name";
	if (kind.startsWith("Multi")) {
		const whole = findName(field.options, text) !== undefined;
		const values = (whole ? [text] : text.split(",").map((v) => v.trim()).filter(Boolean)).map(pick);
		return { shown: values.join(", "), sent: values.map((v) => ({ [key]: v })) };
	}
	if (kind === "State" || kind.startsWith("Single")) {
		const value = pick(text);
		return { shown: value, sent: { [key]: value } };
	}
	throw new Error(`The field ${inline(field.name)} cannot be set from here.`);
}

const optionList = (field: Field) => cut(field.options.map(inline).join(", "), 1500) + (field.complete ? "" : " (there may be more)");

/** Accepts APP-123, a ticket link (/issue/APP-123/title) or a board link (?issue=APP-123). */
function parseId(text: string): string | undefined {
	let id = text.trim();
	if (URL.canParse(id)) {
		const link = new URL(id);
		id = link.searchParams.get("issue") ?? decodeURIComponent(link.pathname.match(/\/issue\/([^/]+)/)?.[1] ?? "");
	}
	return /^[\p{L}\p{N}_]+-\d+$/u.test(id) ? id : undefined;
}

/** The request may have reached YouTrack, but we do not know the result. */
class UnknownResult extends Error {}

export default function (pi: ExtensionAPI) {
	const show = (content: string) => pi.sendMessage({ customType: "youtrack", content, display: true }, { triggerTurn: false });

	let config: Config | undefined;
	let configError = "";
	try {
		config = loadConfig();
	} catch (e) {
		// A missing or broken config must not get in the way of ordinary Pi sessions.
		configError = `YouTrack is not set up. Fill in ${CONFIG_PATH} and run /reload. ${(e as Error).message}`;
	}

	// ---------- YouTrack mode ----------

	const MODE_ENTRY = "youtrack-mode";
	const TOOLS = ["youtrack_search", "youtrack_get_ticket", "youtrack_create_ticket"];
	let mode = false;

	const hasEntry = (ctx: ExtensionContext, type: string) =>
		ctx.sessionManager.getEntries().some((e) => e.type === "custom" && e.customType === type);
	/** A virtual model can pass a request on to any other provider, so its own provider name proves nothing. */
	const allowed = (ctx: ExtensionContext) =>
		!!config && !!ctx.model && ctx.model.api !== "pi-virtual" && config.allowedProviders.includes(ctx.model.provider);
	const refusal = (ctx: ExtensionContext) =>
		configError ||
		(ctx.model?.api === "pi-virtual"
			? "Nothing was sent: this is a virtual model, which can pass the text to another provider. Select the local model itself."
			: "") ||
		`Nothing was sent: model provider "${ctx.model?.provider ?? "not selected"}" is not in allowedProviders in youtrack.json. ` +
		"Add it only if this model runs inside your company.";

	function guard(ctx: ExtensionContext) {
		if (!mode) throw new Error("YouTrack mode is off. Ask the user to run /youtrack.");
		if (!allowed(ctx)) throw new Error(refusal(ctx));
	}

	function applyMode(ctx: ExtensionContext) {
		// /clone and /fork copy only the current branch, so the mark must be on every branch that can hold ticket text.
		if (!ctx.sessionManager.getBranch().some((e) => e.type === "custom" && e.customType === MODE_ENTRY)) pi.appendEntry(MODE_ENTRY);
		pi.setActiveTools(TOOLS);
		if (ctx.hasUI) ctx.ui.setStatus("youtrack-mode", "YouTrack mode: creating a ticket needs your approval, /new to leave");
	}

	/** There is no way back within a session: text from a ticket stays in the history and must not reach bash. */
	function enterMode(ctx: ExtensionContext) {
		if (!allowed(ctx)) throw new Error(refusal(ctx));
		if (hasEntry(ctx, "gitlab-mode")) throw new Error("This session is in GitLab mode. Run /new first, then /youtrack.");
		mode = true;
		applyMode(ctx);
	}

	// The handlers below work without a config too: a session with ticket text must stay locked if the config breaks.
	// A resumed or forked session with YouTrack data gets the same restrictions back.
	pi.on("session_start", (_event, ctx) => {
		mode = hasEntry(ctx, MODE_ENTRY);
		if (mode) applyMode(ctx);
	});

	// /tree restores the tools of the point it goes to, and can bring a summary of ticket text there.
	pi.on("session_tree", (_event, ctx) => {
		if (mode) applyMode(ctx);
	});

	// The list of active tools is only what the model sees. This check is what blocks bash, read, write and the rest.
	pi.on("tool_call", (event) =>
		mode && !TOOLS.includes(event.toolName)
			? { block: true, reason: "Not available in YouTrack mode. Only youtrack_* tools work in this session." }
			: undefined,
	);

	// Switching the model mid-conversation would send the history, tickets included, to the new provider. Block that.
	const leak = (ctx: ExtensionContext) => mode && !allowed(ctx);
	pi.on("input", (_event, ctx) => {
		if (!leak(ctx)) return { action: "continue" };
		if (ctx.hasUI) ctx.ui.notify(refusal(ctx), "error");
		return { action: "handled" };
	});
	pi.on("session_before_compact", (_event, ctx) => (leak(ctx) ? { cancel: true } : undefined));
	pi.on("session_before_tree", (_event, ctx) => (leak(ctx) ? { cancel: true } : undefined));
	pi.on("before_provider_request", (_event, ctx) => {
		if (!leak(ctx)) return undefined;
		ctx.abort();
		return {};
	});

	if (!config) {
		pi.registerCommand("youtrack", { description: "YouTrack (not set up yet)", handler: async () => show(configError) });
		return;
	}
	registerTools(config);

	function registerTools(config: Config) {
		// ---------- Token ----------

		/** Kept in memory only, so that macOS asks for the Keychain item once per Pi start. */
		let token: string | undefined;

		async function getToken(): Promise<string> {
			if (token) return token;
			// The timeout leaves the user time to answer the macOS dialog.
			const res = await pi.exec(
				"/usr/bin/security",
				["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", config.host, "-w"],
				{ timeout: 120_000 },
			);
			const value = res.stdout.trim();
			// Never put the output of this command into an error: it can hold the token.
			if (res.code !== 0 || !/^[\x21-\x7e]+$/.test(value)) {
				throw new Error(`No access to the YouTrack token in Keychain (service ${KEYCHAIN_SERVICE}, account ${config.host}). Add it as the README says, or press Allow when macOS asks.`);
			}
			token = value;
			return token;
		}

		// ---------- YouTrack access ----------

		/** Node ignores certificates that only macOS trusts, such as those of a company CA. Add them. */
		let ca: string[] | undefined;
		const trusted = () => (ca ??= tls.getCACertificates ? [...tls.getCACertificates("default"), ...tls.getCACertificates("system")] : undefined);

		const MAX_BYTES = 5_000_000;

		/** node:https does not follow redirects, so the token never leaves for another address. */
		async function request(method: "GET" | "POST", path: string, params: Record<string, string>, body?: unknown, signal?: AbortSignal): Promise<any> {
			const auth = await getToken();
			const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
				const req = httpsRequest(
					`${config.url}/api/${path}?${new URLSearchParams(params)}`,
					{
						method,
						ca: trusted(),
						rejectUnauthorized: true, // also when NODE_TLS_REJECT_UNAUTHORIZED=0 is set
						signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
						headers: {
							Authorization: `Bearer ${auth}`,
							Accept: "application/json",
							...(body ? { "Content-Type": "application/json" } : {}),
						},
					},
					(res) => {
						const chunks: Buffer[] = [];
						let size = 0;
						res.on("data", (chunk: Buffer) => {
							size += chunk.length;
							if (size > MAX_BYTES) req.destroy(new Error("the response is too large"));
							else chunks.push(chunk);
						});
						res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
						res.on("error", reject);
					},
				);
				req.on("error", reject);
				req.end(body ? JSON.stringify(body) : undefined);
			}).catch((e: Error) => {
				throw new UnknownResult(`No answer from YouTrack: ${cut(clean(e.message), 300)}`);
			});

			let json: any;
			try {
				json = JSON.parse(text);
			} catch {
				// Handled below: errors can come without JSON.
			}
			if (status === 401) {
				token = undefined;
				throw new Error("YouTrack rejected the token (401). Tell the user to create a new one and save it in Keychain.");
			}
			if (status === 403) throw new Error("This YouTrack account has no permission for that (403).");
			if (status === 404) throw new Error("Not found (404). Check the ticket ID with youtrack_search.");
			if (status >= 300 && status < 400) throw new Error(`YouTrack redirects to another address (${status}). Tell the user to fix "url" in youtrack.json.`);
			if (status >= 500) throw new UnknownResult(`YouTrack or a proxy in front of it failed (${status})`);
			if (status !== 200) {
				throw new Error(`YouTrack answered ${status}: ${cut(inline(json?.error_description || json?.error || "no details"), 400)}`);
			}
			if (json === undefined) throw new UnknownResult('The answer is not from the YouTrack API. Tell the user to check "url" in youtrack.json');
			return json;
		}

		const get = (path: string, params: Record<string, string>, signal?: AbortSignal) => request("GET", path, params, undefined, signal);

		/** Returns the project ID as it is written in the config, or undefined when the project is not allowed. */
		const allowedProject = (id: unknown) => config.projects.find((p) => p.toLowerCase() === String(id ?? "").toLowerCase());
		const denied = (what: string) => new Error(`${what} is not in an allowed project. Allowed: ${config.projects.join(", ")}`);

		// ---------- Tools ----------

		const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

		pi.registerTool({
			name: "youtrack_search",
			label: "YouTrack: search",
			description: "Find tickets, newest changes first, 20 at most. Use it when you do not know the ticket ID.",
			promptSnippet: "Find tickets by words, state or assignee",
			defaultActive: false,
			parameters: Type.Object({
				text: Type.Optional(Type.String({ description: "Plain words to look for, for example: login error. Not a query language." })),
				state: Type.Optional(StringEnum(["open", "resolved", "any"], { description: "Default: open" })),
				mine: Type.Optional(Type.Boolean({ description: "true = only tickets assigned to the user" })),
			}),
			async execute(_id, params, signal, _update, ctx) {
				guard(ctx);
				// The model gives plain words. Characters and words with a meaning in YouTrack queries are removed.
				const words = clean(params.text)
					.replace(/[^\p{L}\p{N}_.\s-]/gu, " ")
					.split(/\s+/)
					.map((w) => w.replace(/^[-.]+|[-.]+$/g, ""))
					.filter((w) => w && !/^(and|or|not)$/i.test(w));
				const state = params.state ?? "open";
				const query = [
					...words,
					`project: ${config.projects.join(", ")}`,
					state === "open" ? "#Unresolved" : state === "resolved" ? "#Resolved" : "",
					params.mine ? "for: me" : "",
					"sort by: updated desc",
				].filter(Boolean).join(" ");
				const found = await get("issues", { query, $top: "20", fields: "idReadable,summary,updated,resolved,project(shortName)" }, signal);
				// The query is only a filter. This check is what keeps other projects out.
				const rows = found
					.filter((t: any) => allowedProject(t.project?.shortName))
					.map((t: any) => `${inline(t.idReadable)} ${inline(t.summary)} (${t.resolved ? "resolved" : "open"}, updated ${day(t.updated)})`);
				return reply(rows.length === 0 ? "No tickets found. Try fewer words or state any." : untrusted("tickets", rows.join("\n")));
			},
		});

		const COMMENTS = 20;

		pi.registerTool({
			name: "youtrack_get_ticket",
			label: "YouTrack: read ticket",
			description: "Read one ticket: summary, description, fields, links and the latest comments.",
			promptSnippet: "Read one ticket with its comments",
			defaultActive: false,
			parameters: Type.Object({ ticket: Type.String({ description: "Ticket ID, for example APP-123" }) }),
			async execute(_id, params, signal, _update, ctx) {
				guard(ctx);
				const id = parseId(params.ticket);
				if (!id) throw new Error("Give a ticket ID such as APP-123.");
				if (!allowedProject(id.slice(0, id.lastIndexOf("-")))) throw denied(`Ticket ${id}`);
				const path = `issues/${encodeURIComponent(id)}`;
				const t = await get(
					path,
					{
						fields:
							"idReadable,summary,description,created,updated,resolved,commentsCount,project(shortName),reporter(login,fullName),tags(name)," +
							"customFields(name,value(name,login,fullName,presentation,text)),attachments(name)," +
							"links(direction,linkType(name,sourceToTarget,targetToSource),issues(idReadable,summary,resolved,project(shortName)))",
					},
					signal,
				);
				// A ticket keeps its old ID after a move, so the ID alone does not prove where it is now.
				if (!allowedProject(t.project?.shortName)) throw denied(`Ticket ${id}`);

				const total = Number(t.commentsCount) || 0;
				const comments = total === 0 ? [] : (
					await get(`${path}/comments`, { $skip: String(Math.max(0, total - COMMENTS)), $top: "100", fields: "text,created,deleted,author(login,fullName)" }, signal)
				).filter((c: any) => !c.deleted).slice(-COMMENTS);

				const fields = (t.customFields ?? []).map((f: any) => [inline(f.name), fieldValue(f.value)]).filter(([, v]: string[]) => v);
				const links = (t.links ?? []).flatMap((l: any) => {
					const kind = inline((l.direction === "INWARD" ? l.linkType?.targetToSource : l.linkType?.sourceToTarget) || l.linkType?.name);
					return (l.issues ?? []).map((i: any) =>
						allowedProject(i.project?.shortName)
							? `- ${kind}: ${inline(i.idReadable)} ${inline(i.summary)} (${i.resolved ? "resolved" : "open"})`
							: `- ${kind}: a ticket in a project that is not allowed`,
					);
				});
				const names = (list: any) => (list ?? []).map((x: any) => inline(x.name)).join(", ");
				const out = [
					`${inline(t.idReadable)}: ${inline(t.summary)}`,
					`Status: ${t.resolved ? `resolved ${day(t.resolved)}` : "open"}. Created ${day(t.created)} by ${person(t.reporter)}, updated ${day(t.updated)}`,
					...fields.map(([name, value]: string[]) => `${name}: ${value}`),
				];
				if (t.tags?.length) out.push(`Tags: ${names(t.tags)}`);
				if (t.attachments?.length) out.push(`Attachments (names only): ${names(t.attachments)}`);
				out.push("", "Description:", cut(clean(t.description) || "(empty)", 10_000));
				if (links.length > 0) out.push("", "Links:", cut(links.join("\n"), 3000));
				if (comments.length > 0) {
					out.push("", total > comments.length ? `Latest ${comments.length} of ${total} comments:` : "Comments:");
					for (const c of comments) out.push(`[${day(c.created)}, ${person(c.author)}] ${cut(clean(c.text), 1500)}`);
				}
				return reply(untrusted(`ticket ${id}`, out.join("\n")));
			},
		});

		/**
		 * Shows the whole ticket and asks for a typed "yes".
		 * Pi cuts the top of a dialog that is taller than the terminal, so a long ticket is shown page by page.
		 * The bar before each line shows what is ticket text, so the text cannot imitate the dialog.
		 */
		async function approved(project: string, summary: string, fields: string[], description: string, ctx: ExtensionContext, signal?: AbortSignal): Promise<boolean> {
			const width = Math.max(20, (process.stdout.columns ?? 80) - 6);
			const height = process.stdout.rows ?? 24;
			const lines = [`Summary: ${summary}`, ...fields, "", description || "(no description)"]
				.join("\n")
				.split("\n")
				.flatMap((line) => (line ? wrapTextWithAnsi(line, width) : [""]))
				.map((line) => `│ ${line}`);
			const title = `New ticket in ${project}`;
			// A typed word instead of a Yes/No list: text typed ahead while the model works must not approve anything.
			const question = `Create "${inline(summary)}" in ${project}?`;
			const hint = "Type yes and press Enter to create it. Esc or other text cancels.";
			const retry = "Not created yet: Enter works only after you type yes.";
			const rows = [question, retry, hint].reduce((sum, line) => sum + wrapTextWithAnsi(line, width).length, 0);
			// 16 and 14 lines are taken by the title, borders, key hints and the Pi footer.
			const fits = lines.length <= height - 16 - rows;
			if (!fits) {
				const size = height - 14;
				if (size < 3) throw new Error("The terminal window is too small to show the ticket. Ask the user to make it taller.");
				const pages = Math.ceil(lines.length / size);
				for (let i = 0; i < pages; i++) {
					const next = i + 1 < pages ? "Next page" : "Continue";
					const text = lines.slice(i * size, (i + 1) * size).join("\n");
					const choice = await ctx.ui.select(`${title}, page ${i + 1} of ${pages}\n${text}`, [next, "Cancel"], { signal, blockedKind: "permission" });
					if (choice !== next) return false;
				}
			}
			const text = fits ? `${title}\n${lines.join("\n")}\n\n${question}` : question;
			// An empty Enter is an easy slip, so ask again. The limit is for clients that answer by themselves.
			for (let attempt = 0; attempt < 5; attempt++) {
				const answer = await ctx.ui.input(`${text}\n${attempt > 0 ? `${retry}\n` : ""}${hint}`, "yes", { signal, blockedKind: "permission" });
				if (answer === undefined || signal?.aborted) return false;
				if (answer.trim()) return /^(yes|так)$/i.test(answer.trim());
			}
			return false;
		}

		/** The fields of a project with their types. Without access to the project settings, takes the types from a recent ticket. */
		async function projectFields(project: string, wanted: string[], signal?: AbortSignal): Promise<{ fields: Field[]; readable: boolean }> {
			let readable = true;
			const settings = await get(
				`admin/projects/${encodeURIComponent(project)}/customFields`,
				{ $top: "200", fields: "canBeEmpty,condition(id),defaultValues(id),field(name,fieldType(id)),bundle(values(name,archived))" },
				signal,
			).catch((e) => {
				if (e instanceof UnknownResult) throw e;
				readable = false;
				return [];
			});
			const fields: Field[] = settings.map(toField);
			const missing = (name: string) => !fields.some((f) => nameKey(f.name) === nameKey(name));
			if (wanted.some(missing)) {
				const recent = await get("issues", { query: `project: ${project} sort by: updated desc`, $top: "10", fields: "project(shortName),customFields(name,projectCustomField(field(fieldType(id))))" }, signal);
				for (const t of recent.filter((t: any) => allowedProject(t.project?.shortName))) {
					for (const f of t.customFields ?? []) {
						if (!missing(String(f.name))) continue;
						const simple = f.projectCustomField?.field?.fieldType?.id;
						fields.push({ name: String(f.name), type: String(f.$type), simple, required: false, options: [], complete: false });
					}
				}
			}
			return { fields, readable };
		}

		/** Joins the defaults from the config with the values from the model, and checks them before the user sees the dialog. */
		async function prepareFields(project: string, given: { name: string; value: string }[], signal?: AbortSignal) {
			const wanted = new Map<string, [name: string, value: string]>();
			for (const [name, value] of [...Object.entries(config.defaults[project] ?? {}), ...given.map((f) => [f.name, f.value])] as [string, string][]) {
				if (oneLine(name) && oneLine(value)) wanted.set(nameKey(name), [oneLine(name), oneLine(value)]);
			}
			const { fields: known, readable } = await projectFields(project, [...wanted.values()].map(([name]) => name), signal);
			const lacking = known.filter((f) => f.required && !wanted.has(nameKey(f.name)));
			if (lacking.length > 0) {
				const list = lacking.map((f) => `- ${inline(f.name)}${f.options.length > 0 ? `. Allowed: ${optionList(f)}` : ""}`).join("\n");
				throw new Error(`Nothing was created. Project ${project} needs a value for:\n${untrusted("project fields", list)}\nAsk the user which values to use, then call this tool again with "fields".`);
			}
			return [...wanted.values()].map(([name, value]) => {
				const field = known.find((f) => nameKey(f.name) === nameKey(name));
				if (!field && !readable) {
					throw new Error(`Nothing was created. This account cannot read the field settings of ${project}, and recent tickets do not show the field "${name}". Tell the user to check the name, or to ask the YouTrack admin for access to the project.`);
				}
				if (!field) {
					const names = cut(known.map((f) => inline(f.name)).join(", "), 1500);
					throw new Error(`Nothing was created. Project ${project} has no field "${name}". Its fields:\n${untrusted("project fields", names)}`);
				}
				const { shown, sent } = fieldInput(field, value);
				return { shown: `${oneLine(field.name)}: ${oneLine(shown)}`, sent: { name: field.name, $type: field.type, value: sent } };
			});
		}

		/** The only write. It sends exactly the text that the user saw in the dialog. */
		async function createTicket(
			project: string,
			summary: string,
			description: string,
			given: { name: string; value: string }[],
			ctx: ExtensionContext,
			signal?: AbortSignal,
		): Promise<string> {
			if (!ctx.hasUI) throw new Error("Creating a ticket needs the user's approval, and this Pi run cannot ask for it. Nothing was created.");
			// YouTrack wants the internal ID. Asking for it first also shows a missing project before the dialog.
			const target = await get(`admin/projects/${encodeURIComponent(project)}`, { fields: "id,name,shortName" }, signal);
			if (!allowedProject(target.shortName)) throw denied(`Project ${project}`);
			const fields = await prepareFields(project, given, signal);

			if (!(await approved(`${inline(target.shortName)} (${inline(target.name)})`, summary, fields.map((f) => f.shown), description, ctx, signal))) {
				return "The user did not approve. Nothing was created. Do not try again, ask the user what to change.";
			}
			let made: any;
			try {
				made = await request("POST", "issues", { fields: "idReadable" }, { project: { id: target.id }, summary, description, customFields: fields.map((f) => f.sent) }, signal);
			} catch (e) {
				if (!(e instanceof UnknownResult)) {
					throw new Error(`${(e as Error).message}\nNothing was created. If a field is required, ask the user for its value and pass it in "fields".`);
				}
				throw new Error(`${e.message}. The ticket may exist already. Tell the user to check YouTrack before trying again.`);
			}
			const id = inline(made.idReadable);
			return `Created ${id}: ${config.url}/issue/${id}`;
		}

		const several = config.projects.length > 1;
		// With a single project we do not ask the model for it: fewer parameters, fewer mistakes.
		const projectParam = (several ? { project: StringEnum(config.projects) } : {}) as { project: TSchema };

		pi.registerTool({
			name: "youtrack_create_ticket",
			label: "YouTrack: create ticket",
			description: "Create ONE new ticket. Use it only when the user asked for it. The user sees the text and approves or cancels.",
			promptSnippet: "Create a ticket after the user approves it",
			defaultActive: false,
			executionMode: "sequential", // one dialog at a time
			parameters: Type.Object({
				...projectParam,
				summary: Type.String({ minLength: 1, maxLength: 200, description: "Short title, one line" }),
				description: Type.Optional(Type.String({ maxLength: 4000, description: "Details in Markdown" })),
				fields: Type.Optional(
					Type.Array(Type.Object({ name: Type.String({ maxLength: 100 }), value: Type.String({ maxLength: 500 }) }), {
						maxItems: 30,
						description: 'Other fields, for example [{"name":"Type","value":"Bug"}]. Use only values from the user or from a ticket the user named. Do not guess.',
					}),
				),
			}),
			async execute(_id, params: any, signal, _update, ctx) {
				guard(ctx);
				const project = allowedProject(several ? params.project : config.projects[0]);
				if (!project) throw denied(`Project ${params.project}`);
				const summary = oneLine(params.summary);
				if (!summary) throw new Error("The summary is empty.");
				const description = clean(params.description).replace(/\t/g, "    ").replace(/\n\s*\n\s*\n/g, "\n\n").trim();
				return reply(await createTicket(project, summary, description, params.fields ?? [], ctx, signal));
			},
		});

		// ---------- /youtrack ----------

		pi.registerCommand("youtrack", {
			description: "YouTrack mode: read and create tickets, without bash and file access. /youtrack APP-123 reads a ticket",
			handler: async (args, ctx) => {
				try {
					const id = parseId(args);
					if (args.trim() && !id) throw new Error("Usage: /youtrack or /youtrack APP-123");
					enterMode(ctx);
					await getToken(); // the macOS dialog appears now, not in the middle of an answer
					if (id) {
						pi.sendUserMessage(`Read ticket ${id} and summarize it: what is needed, what is decided, what is still open.`, { deliverAs: "followUp" });
					} else {
						show(`YouTrack mode is on for ${config.projects.join(", ")}. Ask about tickets or ask to create one. Start a new session with /new to get the other tools back.`);
					}
				} catch (e) {
					show((e as Error).message);
				}
			},
		});
	}
}
