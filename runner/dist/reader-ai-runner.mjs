import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
//#region ../frontend/src/utils/aiBookConfig.ts
var DEFAULT_AI_BOOK_CONFIG = {
	modelSource: "browser",
	textBaseUrl: "",
	textApiKey: "",
	textModel: "gpt-4o-mini",
	textUseFullUrl: false,
	imageBaseUrl: "",
	imageApiKey: "",
	imageModel: "gpt-image-1",
	imageSize: "1024x1024",
	imageUseFullUrl: false,
	useBackendProxy: false,
	updateRetryIntervalSeconds: 5,
	updateMaxAttempts: 0,
	updateMaxChapters: 200
};
function isAiBookImageConfigReady(config) {
	if (config.modelSource === "server") return true;
	return Boolean(config.imageBaseUrl.trim() && config.imageModel.trim());
}
//#endregion
//#region ../frontend/src/utils/httpError.ts
function summarizeHttpErrorBody(raw, { fallback, status, maxLength = 260 }) {
	const statusText = status ? ` (${status})` : "";
	const trimmed = raw.trim();
	if (!trimmed) return `${fallback}${statusText}`;
	if (looksLikeHtml(trimmed)) {
		const title = extractHtmlTitle(trimmed);
		const code = extractHtmlErrorCode(trimmed) || (status ? String(status) : "");
		return [`${fallback}${statusText}`, `服务返回 HTML 错误页${code ? `，错误码 ${code}` : ""}${title ? `：${title}` : ""}`].join("，");
	}
	const text = collapseWhitespace(trimmed);
	if (text.length > maxLength) return `${fallback}${statusText}：${text.slice(0, maxLength)}...`;
	return text || `${fallback}${statusText}`;
}
function collapseWhitespace(value) {
	return decodeHtmlEntities(value).replace(/\s+/g, " ").trim();
}
function looksLikeHtml(value) {
	return /^\s*<(?:!doctype\s+html|html|head|body|div|span|p|h1)\b/i.test(value) || /<html[\s>]/i.test(value) || /<\/(?:html|body|head)>/i.test(value);
}
function extractHtmlTitle(value) {
	const match = value.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	return match ? collapseWhitespace(stripTags(match[1])) : "";
}
function extractHtmlErrorCode(value) {
	return (value.match(/(?:Error code|errorcode[_-])\s*(\d{3})/i) || value.match(/\b([45]\d{2})\b/))?.[1] || "";
}
function stripTags(value) {
	return value.replace(/<[^>]*>/g, " ");
}
function decodeHtmlEntities(value) {
	return value.replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, "\"").replace(/&#39;/gi, "'").replace(/&#(\d+);/g, (_match, code) => {
		const value = Number(code);
		return Number.isFinite(value) ? String.fromCharCode(value) : "";
	});
}
//#endregion
//#region ../frontend/src/utils/aiBookUpdateRunner.ts
function getAiBookUpdatePolicy(config) {
	return {
		retryIntervalMs: normalizeInteger(config.updateRetryIntervalSeconds, 1, 600, 5) * 1e3,
		maxAttempts: normalizeInteger(config.updateMaxAttempts, 0, 1e3, 0),
		maxChapters: normalizeInteger(config.updateMaxChapters, 0, 1e5, 200)
	};
}
function resolveAiBookUpdateRange(memory, targetIndex, chapterCount, maxChapters) {
	const normalizedTarget = chapterCount > 0 ? Math.min(Math.max(0, normalizeInteger(targetIndex, 0, chapterCount - 1, 0)), chapterCount - 1) : -1;
	if (normalizedTarget < 0) return {
		startIndex: 0,
		endIndex: -1,
		targetIndex: -1,
		totalChapters: 0
	};
	const startIndex = Math.max(0, normalizeInteger(memory.processedChapterIndex, -1, Number.MAX_SAFE_INTEGER, -1) + 1);
	if (startIndex > normalizedTarget) return {
		startIndex,
		endIndex: normalizedTarget,
		targetIndex: normalizedTarget,
		totalChapters: 0
	};
	const limit = normalizeInteger(maxChapters, 0, 1e5, 0);
	const endIndex = limit > 0 ? Math.min(normalizedTarget, startIndex + limit - 1) : normalizedTarget;
	return {
		startIndex,
		endIndex,
		targetIndex: normalizedTarget,
		totalChapters: endIndex - startIndex + 1
	};
}
function createAiBookAbortError() {
	const error = /* @__PURE__ */ new Error("已停止更新");
	error.name = "AbortError";
	return error;
}
function isAiBookAbortError(error) {
	return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}
function throwIfAiBookAborted(signal) {
	if (signal?.aborted) throw createAiBookAbortError();
}
function waitForAiBookRetry(delayMs, signal) {
	if (signal?.aborted) return Promise.reject(createAiBookAbortError());
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(createAiBookAbortError());
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, Math.max(0, delayMs));
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
async function runAiBookUpdate(params) {
	const { book, chapters, targetIndex, policy, signal, attemptChapter, onEvent } = params;
	const waitForRetry = params.waitForRetry || waitForAiBookRetry;
	const range = resolveAiBookUpdateRange(params.memory, targetIndex, chapters.length, policy.maxChapters);
	let memory = params.memory;
	let processedChapters = 0;
	let attempts = 0;
	const snapshot = {
		startIndex: range.startIndex,
		endIndex: range.endIndex,
		targetIndex: range.targetIndex,
		reachedTarget: false
	};
	if (range.totalChapters === 0) return {
		...snapshot,
		outcome: "nothing",
		memory,
		processedChapters,
		attempts,
		reachedTarget: range.startIndex > range.targetIndex
	};
	for (let index = range.startIndex; index <= range.endIndex; index += 1) {
		const chapter = chapters[index];
		if (!chapter) return {
			...snapshot,
			outcome: "failed",
			memory,
			processedChapters,
			attempts,
			stoppedAtIndex: index,
			error: `找不到第 ${index + 1} 章的目录信息，已停止更新`
		};
		let attempt = 0;
		while (true) {
			if (signal.aborted) return {
				...snapshot,
				outcome: "stopped",
				memory,
				processedChapters,
				attempts,
				stoppedAtIndex: index
			};
			attempt += 1;
			attempts += 1;
			onEvent?.({
				type: "attempt",
				index,
				chapter,
				attempt
			});
			let result;
			try {
				result = await attemptChapter({
					book,
					chapter,
					index,
					attempt,
					memory,
					signal
				});
			} catch (error) {
				result = {
					ok: false,
					memory,
					error: getErrorMessage(error)
				};
			}
			memory = result.memory;
			if (result.ok) {
				processedChapters += 1;
				onEvent?.({
					type: "success",
					index,
					chapter,
					attempt
				});
				break;
			}
			if (result.aborted || signal.aborted) return {
				...snapshot,
				outcome: "stopped",
				memory,
				processedChapters,
				attempts,
				stoppedAtIndex: index
			};
			const error = result.error || "AI 资料更新失败";
			if (!(policy.maxAttempts <= 0 || attempt < policy.maxAttempts)) {
				onEvent?.({
					type: "failed",
					index,
					chapter,
					attempts: attempt,
					error
				});
				return {
					...snapshot,
					outcome: "failed",
					memory,
					processedChapters,
					attempts,
					stoppedAtIndex: index,
					error
				};
			}
			onEvent?.({
				type: "retry-wait",
				index,
				chapter,
				attempt,
				nextAttempt: attempt + 1,
				delayMs: policy.retryIntervalMs,
				error
			});
			try {
				await waitForRetry(policy.retryIntervalMs, signal);
			} catch (waitError) {
				if (isAiBookAbortError(waitError) || signal.aborted) return {
					...snapshot,
					outcome: "stopped",
					memory,
					processedChapters,
					attempts,
					stoppedAtIndex: index
				};
				throw waitError;
			}
		}
	}
	return {
		...snapshot,
		outcome: "completed",
		memory,
		processedChapters,
		attempts,
		reachedTarget: range.endIndex >= range.targetIndex
	};
}
function normalizeInteger(value, min, max, fallback) {
	const number = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(number)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(number)));
}
function getErrorMessage(error) {
	return error?.message || "AI 资料更新失败";
}
//#endregion
//#region ../frontend/src/utils/aiBookGeneration.ts
var MAX_AI_BOOK_AGENT_STEPS = 6;
var MAX_AI_BOOK_SUMMARY_CHARS = 1200;
var AI_BOOK_TOOL_GET_MEMORY = "get_current_memory";
var AI_BOOK_TOOL_GET_CHAPTER = "get_completed_chapter";
var AI_BOOK_TOOL_SAVE_PATCH = "save_memory_patch";
var AI_BOOK_AGENT_TOOLS = [
	{
		type: "function",
		function: {
			name: AI_BOOK_TOOL_GET_MEMORY,
			description: "读取当前已保存的小说 AI 资料。只返回已读进度内的结构化记忆。",
			parameters: {
				type: "object",
				properties: {},
				additionalProperties: false
			}
		}
	},
	{
		type: "function",
		function: {
			name: AI_BOOK_TOOL_GET_CHAPTER,
			description: "读取本次需要处理的已完成章节正文。不会返回未读章节。",
			parameters: {
				type: "object",
				properties: {},
				additionalProperties: false
			}
		}
	},
	{
		type: "function",
		function: {
			name: AI_BOOK_TOOL_SAVE_PATCH,
			description: "提交本章带来的结构化资料增量。必须在已读取当前资料和章节后调用一次作为最终结果。",
			parameters: {
				type: "object",
				additionalProperties: false,
				properties: {
					memory: {
						type: "object",
						additionalProperties: true,
						description: "增量资料，不要整包覆盖。可包含 summary、worldview、characters、relationships、locations。"
					},
					shouldRegenerateMap: {
						type: "boolean",
						description: "只有重要地点、层级、路线或地图结构变化时为 true。"
					},
					mapPrompt: {
						type: "string",
						description: "需要重绘地图时的俯视二维制图提示词。"
					}
				},
				required: ["memory", "shouldRegenerateMap"]
			}
		}
	}
];
function createAiBookUpdateCheckpoint(params) {
	return {
		version: 1,
		bookUrl: params.book.bookUrl,
		chapterIndex: params.chapter.index,
		chapterUrl: params.chapter.url,
		baseProcessedChapterIndex: params.memory.processedChapterIndex,
		modelSource: params.config.modelSource,
		textModel: params.config.textModel,
		nextStep: 0,
		messages: []
	};
}
function isAiBookUpdateCheckpointReusable(checkpoint, params) {
	return Boolean(checkpoint && checkpoint.version === 1 && checkpoint.bookUrl === params.book.bookUrl && checkpoint.chapterIndex === params.chapter.index && checkpoint.chapterUrl === params.chapter.url && checkpoint.baseProcessedChapterIndex === params.memory.processedChapterIndex && checkpoint.modelSource === params.config.modelSource && checkpoint.textModel === params.config.textModel && checkpoint.nextStep > 0 && checkpoint.nextStep < MAX_AI_BOOK_AGENT_STEPS && Array.isArray(checkpoint.messages) && checkpoint.messages.length > 0);
}
function invalidateAiBookUpdateCheckpoint(checkpoint) {
	checkpoint.chapterIndex = -1;
	checkpoint.nextStep = 0;
	checkpoint.messages = [];
}
function buildAiBookPromptMessages({ bookName, chapterTitle, chapterIndex }) {
	return [{
		role: "system",
		content: [
			"你是小说阅读资料维护 agent。",
			"不得使用未读章节，不得补充未来剧情，不得剧透。",
			"必须通过工具按需读取当前资料和本次已完成章节，然后只提交增量 patch。",
			`必须先调用 ${AI_BOOK_TOOL_GET_MEMORY} 和 ${AI_BOOK_TOOL_GET_CHAPTER}，最后调用 ${AI_BOOK_TOOL_SAVE_PATCH} 完成更新。`,
			"不要在普通文本中输出最终 JSON；最终结果必须放在 save_memory_patch 工具参数里。",
			"无法确认的信息必须标记为“推断”或“未知”。",
			"summary 是截至当前已处理章节的累计剧情摘要，不是单章摘要；必须保留并压缩已有 summary，再融入当前章节新增进展。",
			"summary 必须持续压缩，建议 300-800 字；章节很多时只保留主线、重大转折、核心谜团和当前状态，不要逐章累加。",
			"summary 禁止以“本章”“第X章”“章节名：”开头；不要只复述当前章节，也不要丢弃前面章节的关键进展。",
			"summary 是唯一可以记录章节剧情进展的位置；worldview 不是章节简介。",
			"worldview 必须是跨章节可复用的设定集条目，只记录规则、制度、势力、历史、技术/魔法、社会文化、地理环境、组织体系、未确认设定。",
			"worldview 禁止写成本章剧情复述、人物行动流水账、案件经过、章节摘要；不要使用“本章”“这一章”“第X章”“第三章《标题》”作为设定标题或内容主体。",
			"如果当前章节没有新增稳定设定，worldview 必须输出 []；不要为了凑条目把章节内容改写成长段概述。",
			"世界观必须按 category 分类，例如：基础规则、势力制度、历史传说、技术/魔法、社会文化、地理环境、组织体系、未确认信息。",
			"角色和关系必须填写 importance: high|medium|low；只保留推动剧情、反复出现或明确影响主角行动的 high/medium 项。",
			"不要输出不重要、路人、一次性提及、无状态变化的角色；不要输出寒暄、同村、路过、单纯“认识”等低价值关系。",
			"人物关系必须去重：同一对人物的同类关系只输出一条，不要再输出反向重复项；保留信息量更高的描述。",
			"地点必须填写 parentName 表示层级归属；父级必须比子级尺度更大：国家 > 区域/郡 > 城市 > 街区/村镇 > 学校/建筑/住宅 > 房间/设施。",
			"禁止把国家挂在城市下面，禁止把城市挂在学校、建筑、住宅、房间等子地点下面；无法确认父级时 parentName 留空。",
			"只有新增重要地点、地点层级、路线、区域边界或地图结构变化时，shouldRegenerateMap 才能为 true；单纯角色状态或人物关系变化必须为 false。",
			"生成 mapPrompt 时必须写成俯视地图/二维制图提示词，强调区域边界、路线、图例、地图符号和地点标签。",
			"mapPrompt 不要写成场景照片、建筑照片、室内渲染或人物插画；机房、避难所等地点只能作为地图上的标注区域、平面轮廓或图标。"
		].join("\n")
	}, {
		role: "user",
		content: JSON.stringify({
			task: "tool-calling-ai-book-memory-update",
			finalTool: AI_BOOK_TOOL_SAVE_PATCH,
			patchSchema: {
				summary: "string，300-800 字累计已读剧情摘要，必须压缩旧 summary + 当前章节新增进展；禁止写成单章摘要或逐章流水账",
				worldview: [{
					category: "基础规则|势力制度|历史传说|技术/魔法|社会文化|地理环境|组织体系|未确认信息",
					title: "string，设定名，只能是概念/规则/组织/地点体系名，不要写“本章/第X章/剧情/章节名”",
					content: "string，稳定设定说明；禁止以章节号、章节名、时间顺序或角色行动复述开头",
					confidence: "已知|推断|未知",
					importance: "high|medium|low"
				}],
				characters: [{
					name: "string",
					aliases: ["string"],
					status: "string",
					faction: "string",
					location: "string",
					description: "string",
					lastSeenChapter: "string",
					importance: "high|medium|low"
				}],
				relationships: [{
					source: "string",
					target: "string",
					relation: "string",
					status: "string",
					description: "string",
					importance: "high|medium|low"
				}],
				locations: [{
					name: "string",
					parentName: "string or empty for top-level places",
					kind: "string",
					description: "string",
					status: "string",
					relatedCharacters: ["string"],
					firstSeenChapter: "string",
					importance: "high|medium|low"
				}],
				shouldRegenerateMap: "boolean",
				mapPrompt: "string when map should be regenerated; must describe a top-down cartographic world map, not a scene/photo/building illustration"
			},
			qualityRules: [
				"worldview 必须有 category；同一 category 下不要重复 title；只写设定，不写本章简介。",
				"summary 必须是累计压缩摘要；如果已有 summary，先保留旧摘要中的主线，再合并当前章节新增变化，全篇控制在 300-800 字。",
				"剧情经过、角色行动、调查过程、战斗过程写入 summary 或角色状态，不要写入 worldview。",
				"worldview 宁可为空，也不要输出“第X章《标题》：角色先做A、随后做B”的单章总结。",
				"characters 只输出重要角色；背景人物、一次性称呼、无独立状态者不要输出。",
				"relationships 只输出重要关系；同一 source/target/relation 只保留一条，不要反向重复。",
				"locations 必须尽量给 parentName 形成正确层级，父级尺度必须大于子级；无法确认父级时留空。",
				"shouldRegenerateMap 只在地图相关地点信息发生重要变化时为 true。",
				"所有信息只来自工具返回的当前资料和当前章节；不确定就写 推断/未知。"
			],
			bookName,
			chapter: {
				index: chapterIndex,
				title: chapterTitle
			}
		})
	}];
}
async function requestAiBookMemoryUpdate({ config, book, chapter, chapterContent, memory, fetchImpl = fetch, signal, checkpoint }) {
	const checkpointParams = {
		config,
		book,
		chapter,
		memory
	};
	let messages;
	let nextStep = 0;
	if (checkpoint && isAiBookUpdateCheckpointReusable(checkpoint, checkpointParams)) {
		messages = checkpoint.messages;
		nextStep = checkpoint.nextStep;
	} else {
		messages = buildAiBookPromptMessages({
			bookName: book.name,
			chapterTitle: chapter.title,
			chapterIndex: chapter.index,
			chapterContent,
			memory
		});
		if (checkpoint) {
			checkpoint.version = 1;
			checkpoint.bookUrl = book.bookUrl;
			checkpoint.chapterIndex = chapter.index;
			checkpoint.chapterUrl = chapter.url;
			checkpoint.baseProcessedChapterIndex = memory.processedChapterIndex;
			checkpoint.modelSource = config.modelSource;
			checkpoint.textModel = config.textModel;
			checkpoint.nextStep = 0;
			checkpoint.messages = messages;
		}
	}
	for (let step = nextStep; step < MAX_AI_BOOK_AGENT_STEPS; step += 1) {
		throwIfAiBookAborted(signal);
		const response = await requestModelJson({
			config,
			baseUrl: config.textBaseUrl,
			apiKey: config.textApiKey,
			fullUrl: config.textUseFullUrl,
			path: "/v1/chat/completions",
			fetchImpl,
			signal,
			body: {
				model: config.textModel,
				messages,
				tools: AI_BOOK_AGENT_TOOLS,
				tool_choice: "auto",
				temperature: .2
			}
		});
		throwIfAiBookAborted(signal);
		if (!response.ok) throw new Error(await readModelError(response, "AI 资料生成失败"));
		const message = (await response.json()).choices?.[0]?.message;
		const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
		if (toolCalls.length) {
			messages.push({
				role: "assistant",
				content: message?.content || null,
				tool_calls: toolCalls
			});
			let finalUpdate = null;
			for (const toolCall of toolCalls) {
				const result = executeAiBookToolCall(toolCall, {
					book,
					chapter,
					chapterContent,
					memory
				});
				messages.push({
					role: "tool",
					tool_call_id: toolCall.id,
					name: toolCall.function?.name || "",
					content: JSON.stringify(result.content)
				});
				if (result.final && result.raw) finalUpdate = coerceModelUpdate(result.raw, memory, book, chapter);
			}
			if (finalUpdate) {
				if (checkpoint) invalidateAiBookUpdateCheckpoint(checkpoint);
				return finalUpdate;
			}
			if (checkpoint) checkpoint.nextStep = step + 1;
			continue;
		}
		const content = message?.content;
		if (content) {
			const update = coerceModelUpdate(parseJsonContent(content), memory, book, chapter);
			if (checkpoint) invalidateAiBookUpdateCheckpoint(checkpoint);
			return update;
		}
		if (checkpoint) checkpoint.nextStep = step + 1;
	}
	if (checkpoint) invalidateAiBookUpdateCheckpoint(checkpoint);
	throw new Error("AI 资料生成超过工具调用轮次限制");
}
function executeAiBookToolCall(toolCall, { book, chapter, chapterContent, memory }) {
	const name = toolCall.function?.name || "";
	const args = parseToolArguments(toolCall.function?.arguments || "{}");
	if (!args.ok) return { content: {
		ok: false,
		error: args.error
	} };
	if (name === AI_BOOK_TOOL_GET_MEMORY) return { content: {
		ok: true,
		memory: buildAgentMemoryContext(memory)
	} };
	if (name === AI_BOOK_TOOL_GET_CHAPTER) return { content: {
		ok: true,
		book: {
			name: book.name,
			author: book.author,
			bookUrl: book.bookUrl
		},
		chapter: {
			index: chapter.index,
			title: chapter.title,
			content: chapterContent.slice(0, 24e3)
		}
	} };
	if (name === AI_BOOK_TOOL_SAVE_PATCH) return {
		final: true,
		raw: normalizeToolPatch(args.value),
		content: {
			ok: true,
			accepted: true
		}
	};
	return { content: {
		ok: false,
		error: `未知工具：${name}`
	} };
}
function buildAgentMemoryContext(memory) {
	return {
		bookUrl: memory.bookUrl,
		bookName: memory.bookName,
		author: memory.author,
		processedChapterIndex: memory.processedChapterIndex,
		processedChapterTitle: memory.processedChapterTitle,
		summary: memory.summary || "",
		worldview: normalizeWorldview(memory.worldview || []),
		characters: normalizeCharacters(memory.characters || []),
		relationships: normalizeRelationships(memory.relationships || []),
		locations: normalizeLocations(memory.locations || []),
		map: memory.map ? {
			prompt: memory.map.prompt,
			sourceChapterIndex: memory.map.sourceChapterIndex,
			fallback: memory.map.fallback,
			fallbackReason: memory.map.fallbackReason
		} : null,
		mapDirty: Boolean(memory.mapDirty)
	};
}
function parseToolArguments(input) {
	try {
		const parsed = JSON.parse(input || "{}");
		if (!isRecord$1(parsed)) return {
			ok: false,
			error: "工具参数必须是 JSON 对象"
		};
		return {
			ok: true,
			value: parsed
		};
	} catch (error) {
		return {
			ok: false,
			error: `工具参数不是有效 JSON：${error.message}`
		};
	}
}
function normalizeToolPatch(args) {
	return {
		memory: isRecord$1(args.memory) ? args.memory : isRecord$1(args.memoryPatch) ? args.memoryPatch : isRecord$1(args.patch) ? args.patch : args,
		shouldRegenerateMap: readBoolean(args, "shouldRegenerateMap") || readBoolean(args, "mapDirty"),
		mapPrompt: readString(args, "mapPrompt"),
		mapDirty: readBoolean(args, "mapDirty")
	};
}
async function requestAiBookMapImage({ config, prompt, fetchImpl = fetch }) {
	if (!isAiBookImageConfigReady(config)) throw new Error("图片模型未配置");
	const response = await requestModelJson({
		config,
		baseUrl: config.imageBaseUrl,
		apiKey: config.imageApiKey,
		fullUrl: config.imageUseFullUrl,
		path: "/v1/images/generations",
		fetchImpl,
		body: {
			model: config.imageModel,
			prompt: buildMapImagePrompt(prompt),
			size: config.imageSize || "1024x1024",
			response_format: "b64_json",
			n: 1
		}
	});
	if (!response.ok) throw new Error(await readModelError(response, "地图生成失败"));
	const first = (await response.json()).data?.[0];
	if (!first?.b64_json && !first?.url) throw new Error("地图生成结果为空");
	return {
		b64Json: first.b64_json,
		imageUrl: first.url
	};
}
async function uploadGeneratedMap({ b64Json, imageUrl, filename, useBackendProxy = false, fetchImpl = fetch }) {
	const imageSource = imageUrl || "";
	let blob;
	if (b64Json) blob = base64ToBlob(b64Json, "image/png");
	else if (isDataImageUrl(imageSource)) blob = dataUrlToBlob(imageSource);
	else blob = await fetchImageBlob(imageSource, fetchImpl, useBackendProxy);
	const formData = new FormData();
	formData.append("file", blob, filename);
	const headers = {};
	const token = safeLocalStorageGet("accessToken");
	if (token) headers.Authorization = token;
	const response = await fetchImpl("/reader3/uploadFile?type=ai-maps", {
		method: "POST",
		headers,
		body: formData
	});
	if (!response.ok) throw new Error(await readModelError(response, "地图上传失败"));
	const data = await response.json();
	if (data.isSuccess === false) throw new Error(data.errorMsg || "地图上传失败");
	const url = Array.isArray(data.data) ? data.data[0] : "";
	if (!url) throw new Error("地图上传结果为空");
	return url;
}
function createEmptyAiBookMemory(book) {
	return {
		bookUrl: book.bookUrl,
		bookName: book.name,
		author: book.author,
		enabled: false,
		processedChapterIndex: void 0,
		processedChapterTitle: void 0,
		updatedAt: Date.now(),
		summary: "",
		worldview: [],
		characters: [],
		relationships: [],
		locations: [],
		map: null,
		mapDirty: false,
		lastError: void 0
	};
}
function applyMapToMemory(memory, map) {
	return {
		...memory,
		map,
		mapDirty: false,
		updatedAt: Date.now()
	};
}
function applyMapFallbackToMemory(memory, { prompt, reason, sourceChapterIndex, updatedAt = Date.now() }) {
	return {
		...memory,
		map: {
			prompt,
			updatedAt,
			sourceChapterIndex,
			fallback: "relationship-graph",
			fallbackReason: reason
		},
		mapDirty: true,
		updatedAt,
		lastError: void 0
	};
}
function coerceModelUpdate(raw, previous, book, chapter) {
	const rawMemory = raw.memory || raw;
	const worldviewSource = mergeIncrementalItems(previous.worldview, rawMemory.worldview);
	const characterSource = mergeIncrementalItems(previous.characters, rawMemory.characters);
	const relationshipSource = mergeIncrementalItems(previous.relationships, rawMemory.relationships);
	const locationSource = mergeIncrementalItems(previous.locations, rawMemory.locations);
	const worldview = normalizeWorldview(worldviewSource);
	const characters = normalizeCharacters(characterSource);
	const relationships = normalizeRelationships(relationshipSource);
	const locations = normalizeLocations(locationSource);
	const mapPrompt = typeof raw.mapPrompt === "string" ? raw.mapPrompt.trim() : "";
	const shouldRegenerateMap = shouldAcceptMapRegeneration({
		requested: Boolean(raw.shouldRegenerateMap || raw.mapDirty),
		mapPrompt,
		previous,
		locations
	});
	return {
		memory: {
			...previous,
			...rawMemory,
			bookUrl: book.bookUrl,
			bookName: book.name,
			author: book.author,
			enabled: previous.enabled,
			processedChapterIndex: chapter.index,
			processedChapterTitle: chapter.title,
			updatedAt: Date.now(),
			summary: normalizeSummary(rawMemory.summary, previous.summary),
			worldview,
			characters,
			relationships,
			locations,
			map: previous.map || null,
			mapDirty: shouldRegenerateMap,
			lastError: void 0
		},
		shouldRegenerateMap,
		mapPrompt: shouldRegenerateMap ? mapPrompt : void 0
	};
}
function mergeIncrementalItems(previousItems, nextItems) {
	const previousArray = Array.isArray(previousItems) ? previousItems : [];
	return Array.isArray(nextItems) ? [...previousArray, ...nextItems] : previousArray;
}
function normalizeSummary(nextSummary, previousSummary) {
	const previous = (previousSummary || "").trim();
	if (typeof nextSummary !== "string") return previous;
	const next = nextSummary.trim();
	if (!next) return limitSummaryLength(previous);
	if (!previous) return limitSummaryLength(stripSingleChapterSummaryHeading(next));
	if (startsWithSingleChapterSummary(next)) return limitSummaryLength(previous);
	return limitSummaryLength(next);
}
function startsWithSingleChapterSummary(value) {
	return /^(?:本章|本节|这一章)[：:，,]/.test(value.trim()) || /^第\s*(?:\d+|[零〇一二两三四五六七八九十百千万]+)\s*[章节回话卷篇][^。！？；]{0,40}[：:]/.test(value.trim());
}
function stripSingleChapterSummaryHeading(value) {
	return value.trim().replace(/^(?:本章|本节|这一章)[：:，,]\s*/, "").replace(/^第\s*(?:\d+|[零〇一二两三四五六七八九十百千万]+)\s*[章节回话卷篇][^。！？；]{0,40}[：:]\s*/, "").trim();
}
function limitSummaryLength(value) {
	const chars = [...value.trim()];
	if (chars.length <= MAX_AI_BOOK_SUMMARY_CHARS) return value.trim();
	const headLength = Math.floor((MAX_AI_BOOK_SUMMARY_CHARS - 2) * .55);
	const tailLength = MAX_AI_BOOK_SUMMARY_CHARS - 2 - headLength;
	return `${chars.slice(0, headLength).join("")}……${chars.slice(-tailLength).join("")}`;
}
function shouldAcceptMapRegeneration({ requested, mapPrompt, previous, locations }) {
	if (!requested || !mapPrompt) return false;
	if (!previous.map) return true;
	return locationSignature(normalizeLocations(previous.locations || [])) !== locationSignature(locations);
}
function locationSignature(locations) {
	return locations.map((location) => [
		normalizeKey(location.name),
		normalizeKey(location.parentName),
		normalizeKey(location.kind),
		normalizeKey(location.status),
		normalizeKey(location.description)
	].join(":")).sort().join("|");
}
function normalizeWorldview(items) {
	const notes = /* @__PURE__ */ new Map();
	for (const item of items) {
		if (!isRecord$1(item) || isLowImportance(readString(item, "importance"))) continue;
		const title = readString(item, "title");
		const content = readString(item, "content");
		if (!title || !content) continue;
		const category = readString(item, "category") || "基础设定";
		if (isChapterSummaryWorldview(title, content, category)) continue;
		const note = {
			title,
			content,
			category,
			confidence: readString(item, "confidence") || void 0,
			importance: readString(item, "importance") || void 0
		};
		const key = `${normalizeKey(category)}::${normalizeKey(title)}`;
		const existing = notes.get(key);
		notes.set(key, existing ? mergeNote(existing, note) : note);
	}
	return [...notes.values()];
}
function isChapterSummaryWorldview(title, content, category) {
	const categoryKey = normalizeKey(category);
	const contentKey = normalizeKey(content);
	if (/(本章|章节|剧情|简介|概要|经过|第\d+章|第[一二三四五六七八九十百千万]+章)/.test(title)) return true;
	if ([
		"当前事件",
		"章节摘要",
		"剧情进展",
		"本章剧情"
	].some((term) => categoryKey.includes(normalizeKey(term)))) return true;
	if (/^(本章|本节|这一章|此章|第.+章)/.test(content.trim())) return true;
	if (isNarrativeRecapText(title, content)) return true;
	const plotHits = [
		"搜查",
		"担心",
		"登上",
		"指出",
		"加入",
		"透露",
		"引出",
		"随后"
	].filter((term) => contentKey.includes(normalizeKey(term))).length;
	return content.length > 80 && plotHits >= 3 && !isSettingCategory(category);
}
function isNarrativeRecapText(title, content) {
	const trimmed = content.trim();
	const combined = `${title} ${trimmed}`;
	const normalized = normalizeKey(combined);
	const sentenceCount = trimmed.split(/[。！？；]/).filter((part) => part.trim().length > 0).length;
	const chapterReference = /第\s*(?:\d+|[零〇一二两三四五六七八九十百千万]+)\s*[章节回话卷篇]/.test(combined) || [
		"本章",
		"这一章",
		"当前章节",
		"章节内容"
	].some((term) => normalized.includes(normalizeKey(term)));
	const narrativeHits = [
		"随后",
		"然后",
		"接着",
		"回到",
		"看到",
		"告诉",
		"解释",
		"拒绝",
		"催促",
		"等待",
		"躺在",
		"坐在",
		"担心",
		"考虑",
		"讲述",
		"寻找",
		"清晨",
		"下午",
		"晚上",
		"第二天"
	].filter((term) => normalized.includes(normalizeKey(term))).length;
	return chapterReference && trimmed.length > 60 && narrativeHits >= 2 || trimmed.length > 140 && sentenceCount >= 4 && narrativeHits >= 4;
}
function isSettingCategory(category) {
	const key = normalizeKey(category);
	return [
		"基础规则",
		"基础设定",
		"势力制度",
		"历史传说",
		"技术魔法",
		"社会文化",
		"地理环境",
		"组织体系",
		"未确认信息"
	].some((term) => key.includes(normalizeKey(term)));
}
function normalizeCharacters(items) {
	const characters = /* @__PURE__ */ new Map();
	for (const item of items) {
		if (!isRecord$1(item) || isLowImportance(readString(item, "importance"))) continue;
		const name = readString(item, "name");
		if (!name) continue;
		const character = {
			name,
			aliases: uniqueStrings(readStringArray(item, "aliases")),
			status: readString(item, "status") || readString(item, "description") || "状态未知",
			faction: readString(item, "faction") || void 0,
			location: readString(item, "location") || void 0,
			description: readString(item, "description") || void 0,
			lastSeenChapter: readString(item, "lastSeenChapter") || void 0,
			importance: readString(item, "importance") || void 0
		};
		const key = normalizeKey(name);
		const existing = characters.get(key);
		characters.set(key, existing ? mergeCharacter(existing, character) : character);
	}
	return [...characters.values()];
}
function normalizeRelationships(items) {
	const relationships = /* @__PURE__ */ new Map();
	for (const item of items) {
		if (!isRecord$1(item) || isLowImportance(readString(item, "importance"))) continue;
		const source = readString(item, "source");
		const target = readString(item, "target");
		const relation = readString(item, "relation");
		const description = readString(item, "description");
		const status = readString(item, "status");
		const importance = readString(item, "importance");
		if (!source || !target || !relation) continue;
		if (normalizeKey(source) === normalizeKey(target)) continue;
		if (isLowValueRelationship(relation, description || status, importance)) continue;
		const relationship = {
			source,
			target,
			relation,
			status: status || void 0,
			description: description || void 0,
			importance: importance || void 0
		};
		const key = relationshipKey(source, target, relation);
		const existing = relationships.get(key);
		relationships.set(key, existing ? mergeRelationship(existing, relationship) : relationship);
	}
	return [...relationships.values()];
}
function normalizeLocations(items) {
	const locations = /* @__PURE__ */ new Map();
	for (const item of items) {
		if (!isRecord$1(item)) continue;
		const name = readString(item, "name");
		if (!name) continue;
		const parentName = readString(item, "parentName");
		const location = {
			name,
			kind: readString(item, "kind") || void 0,
			parentName: parentName && normalizeKey(parentName) !== normalizeKey(name) ? parentName : void 0,
			description: readString(item, "description") || readString(item, "status") || "",
			status: readString(item, "status") || void 0,
			relatedCharacters: uniqueStrings(readStringArray(item, "relatedCharacters")),
			firstSeenChapter: readString(item, "firstSeenChapter") || void 0,
			importance: readString(item, "importance") || void 0
		};
		const key = normalizeKey(name);
		const existing = locations.get(key);
		locations.set(key, existing ? mergeLocation(existing, location) : location);
	}
	return [...locations.values()];
}
function mergeNote(current, next) {
	return {
		...current,
		content: richerString(current.content, next.content),
		confidence: preferString(current.confidence, next.confidence),
		importance: preferImportance(current.importance, next.importance)
	};
}
function mergeCharacter(current, next) {
	return {
		...current,
		aliases: uniqueStrings([...current.aliases || [], ...next.aliases || []]),
		status: next.status || current.status,
		faction: next.faction || current.faction,
		location: next.location || current.location,
		description: richerString(current.description, next.description),
		lastSeenChapter: next.lastSeenChapter || current.lastSeenChapter,
		importance: preferImportance(current.importance, next.importance)
	};
}
function mergeRelationship(current, next) {
	return {
		...current,
		status: next.status || current.status,
		description: richerString(current.description, next.description),
		importance: preferImportance(current.importance, next.importance)
	};
}
function mergeLocation(current, next) {
	return {
		...current,
		kind: next.kind || current.kind,
		parentName: next.parentName || current.parentName,
		description: richerString(current.description, next.description),
		status: next.status || current.status,
		relatedCharacters: uniqueStrings([...current.relatedCharacters || [], ...next.relatedCharacters || []]),
		firstSeenChapter: current.firstSeenChapter || next.firstSeenChapter,
		importance: preferImportance(current.importance, next.importance)
	};
}
function isRecord$1(value) {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function readString(record, key) {
	const value = record[key];
	return typeof value === "string" ? value.trim() : "";
}
function readStringArray(record, key) {
	const value = record[key];
	if (!Array.isArray(value)) return [];
	return value.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean);
}
function readBoolean(record, key) {
	return record[key] === true;
}
function uniqueStrings(values) {
	const seen = /* @__PURE__ */ new Set();
	const result = [];
	for (const value of values) {
		const key = normalizeKey(value);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		result.push(value);
	}
	return result;
}
function normalizeKey(value) {
	return (value || "").trim().toLowerCase().replace(/[·•・]/g, ".").replace(/\s+/g, "");
}
function isLowImportance(value) {
	const normalized = normalizeKey(value || "");
	if (!normalized) return false;
	return [
		"low",
		"低",
		"低重要性",
		"不重要",
		"路人",
		"背景",
		"minor",
		"background",
		"oneoff",
		"一次性"
	].some((term) => normalized.includes(term));
}
function isLowValueRelationship(relation, detail, importance) {
	const normalizedImportance = normalizeKey(importance);
	if (normalizedImportance.includes("high") || normalizedImportance.includes("medium") || normalizedImportance.includes("高") || normalizedImportance.includes("中")) return false;
	const normalizedRelation = normalizeKey(relation);
	if (![
		"认识",
		"见过",
		"路过",
		"同村",
		"同校",
		"位于",
		"相关"
	].includes(normalizedRelation)) return false;
	return normalizeKey(detail).length < 18;
}
function relationshipKey(source, target, relation) {
	return `${[normalizeKey(source), normalizeKey(target)].sort().join("::")}::${normalizeKey(relation)}`;
}
function richerString(current, next) {
	if (!current) return next || "";
	if (!next) return current;
	return next.length > current.length ? next : current;
}
function preferString(current, next) {
	return current || next || void 0;
}
function preferImportance(current, next) {
	return importanceRank(next) > importanceRank(current) ? next : current || next;
}
function importanceRank(value) {
	const normalized = normalizeKey(value || "");
	if (normalized.includes("high") || normalized.includes("高")) return 3;
	if (normalized.includes("medium") || normalized.includes("中")) return 2;
	if (isLowImportance(value)) return 1;
	return 0;
}
function buildModelHeaders(apiKey) {
	const headers = { "Content-Type": "application/json" };
	if (apiKey.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
	return headers;
}
async function requestModelJson({ config, baseUrl, apiKey, fullUrl, path, body, fetchImpl, signal }) {
	if (config.modelSource === "server") return fetchImpl("/reader3/aiProxy", {
		method: "POST",
		headers: {
			...buildReaderAuthHeaders(),
			"Content-Type": "application/json"
		},
		body: JSON.stringify({
			useServerConfig: true,
			kind: path === "/v1/images/generations" ? "image" : "text",
			path,
			body
		}),
		...signal ? { signal } : {}
	});
	const endpointUrl = fullUrl ? normalizeBaseUrl(baseUrl) : `${normalizeBaseUrl(baseUrl)}${path}`;
	if (config.useBackendProxy) return fetchImpl("/reader3/aiProxy", {
		method: "POST",
		headers: {
			...buildReaderAuthHeaders(),
			"Content-Type": "application/json"
		},
		body: JSON.stringify({
			baseUrl: normalizeBaseUrl(baseUrl),
			apiKey: apiKey.trim(),
			path,
			fullUrl,
			body
		}),
		...signal ? { signal } : {}
	});
	return fetchImpl(endpointUrl, {
		method: "POST",
		headers: buildModelHeaders(apiKey),
		body: JSON.stringify(body),
		...signal ? { signal } : {}
	});
}
function normalizeBaseUrl(url) {
	return url.trim().replace(/\/+$/, "");
}
function buildMapImagePrompt(prompt) {
	return [
		"请生成一张小说世界地图，而不是场景插画。",
		"画面类型：俯视地图（top-down / orthographic map）、二维制图、设定集地图。",
		"必须表现：区域边界、道路或虚线连接、地形/空间分区、地图符号、地点标签、图例、罗盘或比例尺感。",
		"地点呈现方式：机房、避难所等室内或建筑地点只能表现为地图上的标注区域、平面轮廓或小图标。",
		"禁止内容：不要生成写实照片、电影截图、建筑外观特写、室内房间透视图、服务器机柜照片、避难所入口照片。",
		"不要画人物，不要把地点画成可进入的真实建筑场景，不要用巨大门牌或数字替代地图标注。",
		"构图要求：清晰分区，路线关系可读，整体像游戏世界地图、桌面 RPG 区域地图或小说设定集地图。",
		`原始地图信息：${prompt.trim() || "根据已读进度中的已知地点绘制小说世界地图。"}`
	].join("\n");
}
function parseJsonContent(content) {
	const json = extractFirstJsonObject(content.trim());
	try {
		return JSON.parse(json);
	} catch (error) {
		throw new Error(`AI 资料生成结果不是有效 JSON：${error.message}`);
	}
}
function extractFirstJsonObject(content) {
	const text = content.replace(/^```(?:json)?\s*/i, "").trim();
	const start = text.indexOf("{");
	if (start < 0) throw new Error("AI 资料生成结果未包含 JSON 对象");
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < text.length; index += 1) {
		const char = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === "\"") inString = false;
			continue;
		}
		if (char === "\"") inString = true;
		else if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(start, index + 1);
		}
	}
	throw new Error("AI 资料生成结果 JSON 对象不完整");
}
async function readModelError(response, fallback) {
	try {
		if ((response.headers.get("content-type") || "").includes("application/json")) {
			const data = await response.json();
			return data.error?.message || data.errorMsg || `${fallback} (${response.status})`;
		}
		return summarizeHttpErrorBody(await response.text(), {
			fallback,
			status: response.status
		});
	} catch {
		return `${fallback} (${response.status})`;
	}
}
function base64ToBlob(value, contentType) {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return new Blob([bytes], { type: contentType });
}
function isDataImageUrl(value) {
	return value.trim().toLowerCase().startsWith("data:image/");
}
function dataUrlToBlob(value) {
	const dataUrl = value.trim();
	const commaIndex = dataUrl.indexOf(",");
	if (commaIndex < 0 || !dataUrl.toLowerCase().startsWith("data:")) throw new Error("地图图片 data URL 无效");
	const metadata = dataUrl.slice(5, commaIndex);
	const data = dataUrl.slice(commaIndex + 1);
	const parts = metadata.split(";").filter(Boolean);
	const contentType = parts[0] || "text/plain";
	if (!contentType.toLowerCase().startsWith("image/")) throw new Error("地图图片 data URL 不是图片");
	if (parts.some((part) => part.toLowerCase() === "base64")) return base64ToBlob(data.trim(), contentType);
	return new Blob([decodeURIComponent(data)], { type: contentType });
}
async function fetchImageBlob(imageUrl, fetchImpl, useBackendProxy) {
	if (!imageUrl) throw new Error("地图图片地址为空");
	const response = useBackendProxy ? await fetchImpl("/reader3/aiProxyImage", {
		method: "POST",
		headers: {
			...buildReaderAuthHeaders(),
			"Content-Type": "application/json"
		},
		body: JSON.stringify({ url: imageUrl })
	}) : await fetchImpl(imageUrl);
	if (!response.ok) throw new Error(await readModelError(response, "地图图片下载失败"));
	return response.blob();
}
function buildReaderAuthHeaders() {
	const headers = {};
	const token = safeLocalStorageGet("accessToken");
	if (token) headers.Authorization = token;
	return headers;
}
function safeLocalStorageGet(key) {
	try {
		return localStorage.getItem(key) || "";
	} catch {
		return "";
	}
}
//#endregion
//#region ../frontend/src/utils/aiBookChapterFilter.ts
var NON_STORY_TITLE_PATTERNS = [
	/番外/,
	/外传/,
	/新书/,
	/新番外/,
	/公告/,
	/通知/,
	/说明/,
	/感言/,
	/请假/,
	/断更/,
	/恢复更新/,
	/更新时间/,
	/求票/,
	/月票/,
	/推荐票/,
	/打赏/,
	/推书/,
	/书友群/,
	/群号/,
	/活动/,
	/抽奖/,
	/实体书/,
	/出版/,
	/完本/,
	/上架/
];
var PROLOGUE_PATTERNS = [
	/^序章$/,
	/^楔子$/,
	/^引子$/,
	/^序$/,
	/^前言$/
];
function shouldSkipAiBookChapter(chapter, chapters = []) {
	const title = normalizeChapterTitle(chapter.title);
	if (!title) return true;
	if (PROLOGUE_PATTERNS.some((pattern) => pattern.test(title))) return false;
	if (NON_STORY_TITLE_PATTERNS.some((pattern) => pattern.test(title))) return true;
	return isFrontLoadedLatestChapter(chapter, chapters);
}
function isFrontLoadedLatestChapter(chapter, chapters) {
	if (!chapters.length || chapter.index > 30) return false;
	const ordinal = extractChapterOrdinal(chapter.title);
	if (!ordinal || ordinal < 50) return false;
	const firstMainIndex = chapters.findIndex((item) => {
		const itemTitle = normalizeChapterTitle(item.title);
		if (PROLOGUE_PATTERNS.some((pattern) => pattern.test(itemTitle))) return false;
		return extractChapterOrdinal(item.title) === 1;
	});
	if (firstMainIndex >= 0 && chapter.index < firstMainIndex) return true;
	return chapters.slice(chapter.index + 1, Math.min(chapters.length, chapter.index + 20)).some((item) => {
		const nextOrdinal = extractChapterOrdinal(item.title);
		return typeof nextOrdinal === "number" && nextOrdinal <= 10;
	});
}
function extractChapterOrdinal(title) {
	const normalized = normalizeChapterTitle(title);
	if (!normalized) return null;
	const arabic = normalized.match(/^(?:第)?\s*(\d{1,5})\s*(?:[章章节回话集部卷篇\.、:：\s]|$)/);
	if (arabic) return Number(arabic[1]);
	const chinese = normalized.match(/^第?\s*([零〇一二两三四五六七八九十百千万]+)\s*(?:章|节|回|话|集|部|卷|篇)/);
	if (chinese) return parseChineseNumber(chinese[1]);
	return null;
}
function normalizeChapterTitle(title) {
	return title.replace(/\s+/g, "").replace(/[【】《》（）()]/g, "").trim();
}
function parseChineseNumber(value) {
	const digits = {
		零: 0,
		"〇": 0,
		一: 1,
		二: 2,
		两: 2,
		三: 3,
		四: 4,
		五: 5,
		六: 6,
		七: 7,
		八: 8,
		九: 9
	};
	const units = {
		十: 10,
		百: 100,
		千: 1e3,
		万: 1e4
	};
	let total = 0;
	let section = 0;
	let number = 0;
	for (const char of value) {
		if (char in digits) {
			number = digits[char];
			continue;
		}
		const unit = units[char];
		if (!unit) return null;
		if (unit === 1e4) {
			section = (section + number) * unit;
			total += section;
			section = 0;
		} else section += (number || 1) * unit;
		number = 0;
	}
	return total + section + number;
}
//#endregion
//#region ../frontend/src/utils/aiBookLedger.ts
var VALID_STATUSES = [
	"success",
	"skipped",
	"failed"
];
var MAX_ERROR_LENGTH = 500;
function createEmptyAiBookUpdateLedgerDocument() {
	return {
		version: 1,
		books: {}
	};
}
function normalizeAiBookUpdateLedgerDocument(raw) {
	const empty = createEmptyAiBookUpdateLedgerDocument();
	if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.books)) return empty;
	const books = {};
	for (const [bookUrl, rawLedger] of Object.entries(raw.books)) {
		if (!isRecord(rawLedger) || rawLedger.version !== 1 || !isRecord(rawLedger.chapters)) continue;
		const chapters = {};
		for (const rawRecord of Object.values(rawLedger.chapters)) {
			if (!isRecord(rawRecord)) continue;
			const chapterIndex = toInteger(rawRecord.chapterIndex);
			const status = rawRecord.status;
			if (chapterIndex == null || chapterIndex < 0 || !VALID_STATUSES.includes(status)) continue;
			chapters[String(chapterIndex)] = {
				chapterIndex,
				chapterTitle: typeof rawRecord.chapterTitle === "string" ? rawRecord.chapterTitle : "",
				status,
				attempts: Math.max(0, toInteger(rawRecord.attempts) ?? 0),
				updatedAt: toInteger(rawRecord.updatedAt) ?? 0,
				lastError: typeof rawRecord.lastError === "string" ? rawRecord.lastError.slice(0, MAX_ERROR_LENGTH) : void 0,
				lastErrorAt: toInteger(rawRecord.lastErrorAt)
			};
		}
		books[bookUrl] = {
			version: 1,
			bookUrl: typeof rawLedger.bookUrl === "string" ? rawLedger.bookUrl : bookUrl,
			bookName: typeof rawLedger.bookName === "string" ? rawLedger.bookName : void 0,
			updatedAt: toInteger(rawLedger.updatedAt) ?? 0,
			chapters
		};
	}
	return {
		version: 1,
		books
	};
}
function recordAiBookChapterOutcome(document, params) {
	const now = params.at ?? Date.now();
	const currentBook = document.books[params.bookUrl];
	const key = String(params.chapter.index);
	const existing = currentBook?.chapters[key];
	const attempts = params.status === "skipped" ? existing?.attempts ?? 0 : (existing?.attempts ?? 0) + 1;
	const error = params.status === "failed" ? (params.error || "AI 资料更新失败").slice(0, MAX_ERROR_LENGTH) : existing?.lastError;
	const record = {
		chapterIndex: params.chapter.index,
		chapterTitle: params.chapter.title,
		status: params.status,
		attempts,
		updatedAt: now,
		lastError: error,
		lastErrorAt: params.status === "failed" ? now : existing?.lastErrorAt
	};
	const ledger = {
		version: 1,
		bookUrl: params.bookUrl,
		bookName: params.bookName || currentBook?.bookName,
		updatedAt: now,
		chapters: {
			...currentBook?.chapters || {},
			[key]: record
		}
	};
	return {
		version: 1,
		books: {
			...document.books,
			[params.bookUrl]: ledger
		}
	};
}
function mergeAiBookUpdateLedgerDocuments(base, extra) {
	const out = normalizeAiBookUpdateLedgerDocument(base);
	for (const [bookUrl, extraBook] of Object.entries(extra.books || {})) {
		if (!extraBook) continue;
		const existing = out.books[bookUrl];
		if (!existing) {
			out.books[bookUrl] = {
				...extraBook,
				chapters: { ...extraBook.chapters }
			};
			continue;
		}
		existing.updatedAt = Math.max(existing.updatedAt || 0, extraBook.updatedAt || 0);
		if (extraBook.bookName) existing.bookName = extraBook.bookName;
		for (const [key, record] of Object.entries(extraBook.chapters || {})) {
			const prev = existing.chapters[key];
			if (!prev || (record.updatedAt || 0) >= (prev.updatedAt || 0)) existing.chapters[key] = {
				...record,
				attempts: Math.max(record.attempts || 0, prev?.attempts || 0)
			};
		}
	}
	return out;
}
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function toInteger(value) {
	const number = typeof value === "number" ? value : Number(value);
	return Number.isFinite(number) ? Math.trunc(number) : void 0;
}
//#endregion
//#region runner.ts
var MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
var RUNNER_HOME = process.env.READER_AI_RUNNER_HOME || MODULE_DIR;
var SECRET_FILE = path.join(RUNNER_HOME, "secret.json");
var STATE_FILE = path.join(RUNNER_HOME, "state.json");
var CHECKPOINT_FILE = path.join(RUNNER_HOME, "checkpoint.json");
var LS_FILE = path.join(RUNNER_HOME, "local-storage.json");
var FOLLOW_IDLE_MS = 6e4;
var OUTER_RETRY_MS = 3e4;
var LEDGER_MIN_WRITE_GAP_MS = 3e3;
var ACTIVE_STATUSES = new Set([
	"running",
	"waiting",
	"idle-waiting",
	"stopping"
]);
function readJsonFile(file, fallback) {
	try {
		const raw = fs.readFileSync(file, "utf8");
		return JSON.parse(raw);
	} catch {
		return fallback;
	}
}
function writeJsonFileAtomic(file, value, mode = 384) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode });
	fs.chmodSync(tmp, mode);
	fs.renameSync(tmp, file);
}
function loadSecret() {
	const secret = readJsonFile(SECRET_FILE, null);
	if (!secret?.password || !secret.username) {
		if (process.env.READER_AI_RUNNER_IMPORT_ONLY === "1") return {
			baseUrl: "http://127.0.0.1:4786",
			username: "test",
			password: "test",
			token: "test-token",
			port: 4787
		};
		throw new Error(`缺少 ${SECRET_FILE} 或其中没有 username/password`);
	}
	return {
		baseUrl: (secret.baseUrl || "http://127.0.0.1:4786").replace(/\/+$/, ""),
		username: secret.username,
		password: secret.password,
		token: secret.token || "",
		port: Number(secret.port) || 4787
	};
}
var secret = loadSecret();
var lsData = readJsonFile(LS_FILE, {});
var localStorageShim = {
	getItem(key) {
		return Object.prototype.hasOwnProperty.call(lsData, key) ? lsData[key] : null;
	},
	setItem(key, value) {
		lsData[key] = String(value);
		try {
			writeJsonFileAtomic(LS_FILE, lsData);
		} catch (error) {
			logError("localStorage 持久化失败", error);
		}
	},
	removeItem(key) {
		delete lsData[key];
		try {
			writeJsonFileAtomic(LS_FILE, lsData);
		} catch {}
	},
	clear() {
		for (const key of Object.keys(lsData)) delete lsData[key];
	}
};
globalThis.localStorage = localStorageShim;
var state = readJsonFile(STATE_FILE, {
	desiredMode: "stopped",
	bookUrl: "",
	config: null,
	lastResults: {}
});
if (!state.lastResults || typeof state.lastResults !== "object") state.lastResults = {};
var activeRun = null;
var startLock = Promise.resolve();
var runCounter = 0;
var accessToken = localStorageShim.getItem("accessToken") || "";
var loginPromise = null;
var lastUsername = state.config ? secret.username : "";
function log(message) {
	console.log(`[${(/* @__PURE__ */ new Date()).toISOString()}] ${message}`);
}
function logError(message, error) {
	console.error(`[${(/* @__PURE__ */ new Date()).toISOString()}] ${message}:`, error instanceof Error ? error.message : error);
}
function saveState() {
	try {
		writeJsonFileAtomic(STATE_FILE, state);
	} catch (error) {
		logError("写入 state.json 失败", error);
	}
}
function saveCheckpointFile(bookUrl, checkpoint) {
	try {
		writeJsonFileAtomic(CHECKPOINT_FILE, {
			key: `${secret.username}:${bookUrl}`,
			checkpoint
		});
	} catch (error) {
		logError("保存断点 checkpoint 失败", error);
	}
}
function clearCheckpointFile() {
	try {
		fs.rmSync(CHECKPOINT_FILE, { force: true });
	} catch {}
}
function readCheckpointFile(bookUrl) {
	const raw = readJsonFile(CHECKPOINT_FILE, null);
	if (!raw || raw.key !== `${secret.username}:${bookUrl}` || !raw.checkpoint) return null;
	return raw.checkpoint;
}
function normalizeAiBookConfig(raw) {
	const base = {
		...DEFAULT_AI_BOOK_CONFIG,
		...raw || {}
	};
	return {
		...base,
		modelSource: base.modelSource === "server" ? "server" : "browser",
		updateRetryIntervalSeconds: Math.min(600, Math.max(1, Math.trunc(Number(base.updateRetryIntervalSeconds) || 5))),
		updateMaxAttempts: Math.min(1e3, Math.max(0, Math.trunc(Number(base.updateMaxAttempts) || 0))),
		updateMaxChapters: Math.min(1e5, Math.max(0, Math.trunc(Number(base.updateMaxChapters) || 0)))
	};
}
async function login(force = false) {
	if (loginPromise && !force) return loginPromise;
	const run = (async () => {
		const resp = await fetch(`${secret.baseUrl}/reader3/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				username: secret.username,
				password: secret.password,
				isLogin: true
			}),
			signal: AbortSignal.timeout(3e4)
		});
		const data = await resp.json();
		const token = data.data?.accessToken;
		if (!resp.ok || data.isSuccess === false || !token) throw new Error(`登录失败: ${data.errorMsg || resp.status}`);
		accessToken = token;
		localStorageShim.setItem("accessToken", token);
		log("已登录 Reader 后端");
		return token;
	})();
	loginPromise = run;
	try {
		return await run;
	} finally {
		if (loginPromise === run) loginPromise = null;
	}
}
async function ensureToken() {
	if (!accessToken) await login();
	return accessToken;
}
var runnerFetch = async (input, init) => {
	const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	const fullUrl = rawUrl.startsWith("/") ? `${secret.baseUrl}${rawUrl}` : rawUrl;
	const isReaderApi = fullUrl.startsWith(`${secret.baseUrl}/reader3/`);
	const timeoutMs = rawUrl.includes("/aiProxy") || !isReaderApi ? 33e4 : 6e4;
	const doFetch = async (retryAuth) => {
		const headers = new Headers(init?.headers || void 0);
		if (isReaderApi) {
			const token = await ensureToken();
			headers.set("Authorization", token);
		}
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
		const resp = await fetch(fullUrl, {
			...init,
			headers,
			signal
		});
		const contentType = resp.headers.get("content-type") || "";
		if (isReaderApi && (contentType.includes("json") || contentType.includes("text"))) {
			const text = await resp.text();
			if ((resp.status === 401 || text.includes("\"NEED_LOGIN\"") || text.includes("NEED_LOGIN")) && retryAuth) {
				accessToken = "";
				localStorageShim.removeItem("accessToken");
				await login(true);
				return doFetch(false);
			}
			if (rawUrl.includes("/reader3/aiProxy") && activeRun?.checkpoint) scheduleCheckpointFlush(activeRun);
			return new Response(text, {
				status: resp.status,
				statusText: resp.statusText,
				headers: resp.headers
			});
		}
		return resp;
	};
	return doFetch(true);
};
var checkpointFlushTimer = null;
function scheduleCheckpointFlush(run) {
	if (checkpointFlushTimer) clearTimeout(checkpointFlushTimer);
	checkpointFlushTimer = setTimeout(() => {
		checkpointFlushTimer = null;
		if (activeRun?.runId === run.runId && run.checkpoint) saveCheckpointFile(run.bookUrl, run.checkpoint);
	}, 400);
}
async function apiPost(endpoint, body, timeoutMs = 6e4) {
	const resp = await runnerFetch(`${secret.baseUrl}/reader3${endpoint}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body ?? {}),
		signal: AbortSignal.timeout(timeoutMs)
	});
	const data = await resp.json();
	if (!resp.ok || data.isSuccess === false) throw new Error(data.errorMsg || `接口 ${endpoint} 请求失败 (${resp.status})`);
	return data.data;
}
async function apiGet(endpoint) {
	const resp = await runnerFetch(`${secret.baseUrl}/reader3${endpoint}`, {
		method: "GET",
		signal: AbortSignal.timeout(6e4)
	});
	const data = await resp.json();
	if (!resp.ok || data.isSuccess === false) throw new Error(data.errorMsg || `接口 ${endpoint} 请求失败 (${resp.status})`);
	return data.data;
}
async function getReaderConfigOrEmpty() {
	try {
		return await apiGet("/getUserConfig");
	} catch (error) {
		if (error?.message?.includes("没有备份文件")) return {};
		throw error;
	}
}
async function persistRunLedger(run) {
	if (run.ledgerTimer) {
		clearTimeout(run.ledgerTimer);
		run.ledgerTimer = null;
	}
	const waitMs = Math.max(0, LEDGER_MIN_WRITE_GAP_MS - (Date.now() - run.lastLedgerWriteAt));
	if (waitMs > 0) await sleep(waitMs, void 0);
	run.lastLedgerWriteAt = Date.now();
	try {
		const freshRaw = await getReaderConfigOrEmpty();
		const fresh = freshRaw && typeof freshRaw === "object" && !Array.isArray(freshRaw) ? freshRaw : {};
		const mergedLedger = mergeAiBookUpdateLedgerDocuments(normalizeAiBookUpdateLedgerDocument(fresh.aiBookUpdateLedgers), run.ledgerDoc);
		await apiPost("/saveUserConfig", {
			...fresh,
			...secret.token ? { aiBookRunnerToken: secret.token } : {},
			aiBookUpdateLedgers: mergedLedger
		});
		run.ledgerDoc = mergedLedger;
		run.ledgerDirty = false;
	} catch (error) {
		logError("台账同步失败", error);
	}
}
function scheduleRunLedgerPersist(run) {
	run.ledgerDirty = true;
	if (run.ledgerTimer) return;
	run.ledgerTimer = setTimeout(() => {
		run.ledgerTimer = null;
		persistRunLedger(run);
	}, LEDGER_MIN_WRITE_GAP_MS);
	run.ledgerTimer.unref?.();
}
function recordRunLedger(run, book, chapter, result) {
	if (!result.ok && result.aborted) return;
	const status = result.ok ? result.skipped ? "skipped" : "success" : "failed";
	run.ledgerDoc = recordAiBookChapterOutcome(run.ledgerDoc, {
		bookUrl: book.bookUrl,
		bookName: book.name,
		chapter,
		status,
		error: result.ok ? void 0 : result.error
	});
	scheduleRunLedgerPersist(run);
}
function sleep(ms, signal) {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
function shortError(message) {
	const collapsed = message.replace(/\s+/g, " ").trim();
	return collapsed.length > 160 ? `${collapsed.slice(0, 160)}...` : collapsed;
}
function touch(run) {
	run.snapshot.updatedAt = Date.now();
}
function updateDesiredState(partial) {
	Object.assign(state, partial);
	saveState();
}
function rememberLastResult(run) {
	state.lastResults[run.bookUrl] = { ...run.snapshot };
	if (state.desiredMode === "stopped" || state.bookUrl !== run.bookUrl || !ACTIVE_STATUSES.has(run.snapshot.status)) saveState();
}
async function saveSkippedMemory(book, chapter, current) {
	return apiPost("/saveAiBookMemory", {
		...current,
		bookUrl: book.bookUrl,
		bookName: book.name,
		author: book.author,
		processedChapterIndex: Math.max(current.processedChapterIndex ?? -1, chapter.index),
		processedChapterTitle: chapter.title,
		lastError: void 0,
		updatedAt: Date.now()
	});
}
async function redrawRunMap(run, book, prompt, sourceChapterIndex, current) {
	run.snapshot.status = "running";
	run.snapshot.message = `第 ${sourceChapterIndex + 1} 章正文资料已保存，正在生成地图...`;
	touch(run);
	try {
		const image = await requestAiBookMapImage({
			config: run.config,
			prompt,
			fetchImpl: runnerFetch
		});
		return await apiPost("/saveAiBookMemory", applyMapToMemory(current, {
			imageUrl: await uploadGeneratedMap({
				b64Json: image.b64Json,
				imageUrl: image.imageUrl,
				filename: `${Date.now()}-${book.bookUrl.slice(-12).replace(/[^a-zA-Z0-9]/g, "") || "map"}.png`,
				useBackendProxy: run.config.useBackendProxy || run.config.modelSource === "server",
				fetchImpl: runnerFetch
			}),
			prompt,
			updatedAt: Date.now(),
			sourceChapterIndex
		}));
	} catch (error) {
		if (run.controller.signal.aborted) return current;
		const fallback = applyMapFallbackToMemory(current, {
			prompt,
			reason: `${error.message || "地图生成失败"}，已显示关系图`,
			sourceChapterIndex
		});
		return apiPost("/saveAiBookMemory", fallback).catch(() => fallback);
	}
}
async function attemptRunChapter(run, book, chapters, chapter, attemptMemory, signal, index) {
	const finish = async (result) => {
		recordRunLedger(run, book, chapter, result);
		return result;
	};
	if (shouldSkipAiBookChapter(chapter, chapters)) try {
		return await finish({
			ok: true,
			skipped: true,
			memory: await saveSkippedMemory(book, chapter, attemptMemory)
		});
	} catch (error) {
		if (signal.aborted) return {
			ok: false,
			aborted: true,
			error: "已停止更新",
			memory: attemptMemory
		};
		return finish({
			ok: false,
			memory: attemptMemory,
			error: error.message || "跳过章节保存失败"
		});
	}
	let chapterContent;
	try {
		chapterContent = await apiPost("/getBookContent", {
			chapterUrl: chapter.url,
			bookSourceUrl: book.origin
		});
	} catch (error) {
		if (signal.aborted || isAiBookAbortError(error)) return {
			ok: false,
			aborted: true,
			error: "已停止更新",
			memory: attemptMemory
		};
		return finish({
			ok: false,
			memory: attemptMemory,
			error: error.message || "章节正文读取失败"
		});
	}
	if (signal.aborted) return {
		ok: false,
		aborted: true,
		error: "已停止更新",
		memory: attemptMemory
	};
	const checkpointParams = {
		config: run.config,
		book,
		chapter,
		memory: attemptMemory
	};
	if (!run.checkpoint || !isAiBookUpdateCheckpointReusable(run.checkpoint, checkpointParams)) {
		const saved = readCheckpointFile(book.bookUrl);
		run.checkpoint = saved && isAiBookUpdateCheckpointReusable(saved, checkpointParams) ? saved : createAiBookUpdateCheckpoint(checkpointParams);
	}
	const checkpoint = run.checkpoint;
	const syncCheckpoint = () => {
		if (run.checkpoint && isAiBookUpdateCheckpointReusable(run.checkpoint, checkpointParams)) saveCheckpointFile(book.bookUrl, run.checkpoint);
		else clearCheckpointFile();
	};
	try {
		run.snapshot.status = "running";
		run.snapshot.chapterIndex = index;
		run.snapshot.chapterTitle = chapter.title;
		run.snapshot.message = `后台更新第 ${index + 1} 章《${chapter.title}》AI 资料...`;
		touch(run);
		const update = await requestAiBookMemoryUpdate({
			config: run.config,
			book,
			chapter,
			chapterContent,
			memory: attemptMemory,
			fetchImpl: runnerFetch,
			signal,
			checkpoint
		});
		syncCheckpoint();
		if (signal.aborted) return {
			ok: false,
			aborted: true,
			error: "已停止更新",
			memory: attemptMemory
		};
		let next = await apiPost("/saveAiBookMemory", update.memory);
		if (update.shouldRegenerateMap && update.mapPrompt && !signal.aborted) next = await redrawRunMap(run, book, update.mapPrompt, chapter.index, next);
		run.checkpoint = null;
		clearCheckpointFile();
		return await finish({
			ok: true,
			memory: next
		});
	} catch (error) {
		if (signal.aborted || isAiBookAbortError(error)) {
			syncCheckpoint();
			return {
				ok: false,
				aborted: true,
				error: "已停止更新",
				memory: attemptMemory
			};
		}
		syncCheckpoint();
		const message = error?.message || "AI 资料更新失败";
		run.snapshot.lastError = message;
		return finish({
			ok: false,
			memory: attemptMemory,
			error: message
		});
	}
}
function markRunStoppedIntent(run, desiredMode = "stopped") {
	if (state.bookUrl === run.bookUrl) updateDesiredState({
		desiredMode,
		bookUrl: run.bookUrl
	});
}
async function executeRun(run) {
	const signal = run.controller.signal;
	try {
		while (!signal.aborted) {
			let shouldContinue = false;
			try {
				shouldContinue = await runPass(run);
			} catch (error) {
				if (signal.aborted || state.bookUrl !== run.bookUrl || state.desiredMode === "stopped") {
					run.snapshot.status = signal.aborted ? "stopped" : "failed";
					touch(run);
					if (!signal.aborted) rememberLastResult(run);
					return;
				}
				const message = error?.message || String(error);
				logError("后台更新循环异常", error);
				run.snapshot.status = "waiting";
				run.snapshot.lastError = message;
				run.snapshot.message = `后台更新遇到异常：${shortError(message)}，${Math.round(OUTER_RETRY_MS / 1e3)} 秒后自动恢复`;
				run.snapshot.nextRetryAt = Date.now() + OUTER_RETRY_MS;
				touch(run);
				await persistRunLedger(run).catch(() => void 0);
				await sleep(OUTER_RETRY_MS, signal);
				shouldContinue = !signal.aborted;
			}
			if (!shouldContinue) break;
		}
		if (signal.aborted) {
			run.snapshot.status = "stopped";
			run.snapshot.message = "已停止后台更新，已完成章节进度已保存，未完成章节不会跳过";
			touch(run);
			markRunStoppedIntent(run);
			rememberLastResult(run);
		}
	} finally {
		if (run.ledgerTimer) clearTimeout(run.ledgerTimer);
		if (run.ledgerDirty) await persistRunLedger(run).catch(() => void 0);
		if (activeRun?.runId === run.runId && !ACTIVE_STATUSES.has(run.snapshot.status)) activeRun = null;
	}
}
async function resolveEffectiveModelConfig(config) {
	if (config.modelSource === "browser" && !config.textBaseUrl.trim()) {
		const serverCfg = await apiGet("/getAiModelConfig").catch(() => null);
		if (serverCfg?.canUseServerModel && serverCfg.config?.text?.enabled) return {
			...config,
			modelSource: "server",
			useBackendProxy: true
		};
	}
	return config;
}
async function runPass(run) {
	const signal = run.controller.signal;
	run.config = await resolveEffectiveModelConfig(run.config);
	const book = await apiPost("/getShelfBook", { url: run.bookUrl });
	run.snapshot.bookName = book.name || run.snapshot.bookName;
	const rawChapters = await apiPost("/getChapterList", {
		bookUrl: book.bookUrl,
		bookSourceUrl: book.origin
	});
	const chapters = (Array.isArray(rawChapters) ? rawChapters : []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
	if (!chapters.length) throw new Error("未获取到书籍目录");
	const currentMemory = await apiPost("/getAiBookMemory", { bookUrl: book.bookUrl }) || createEmptyAiBookMemory(book);
	const durIndex = Math.max(0, Number(book.durChapterIndex) || 0);
	const readingTarget = Math.max(0, Math.min(chapters.length - 1, durIndex));
	const targetIndex = run.mode === "once" ? Math.max(0, Math.min(chapters.length - 1, run.fixedTargetIndex ?? readingTarget)) : readingTarget;
	run.snapshot.targetIndex = targetIndex;
	if ((currentMemory.processedChapterIndex ?? -1) >= targetIndex) {
		run.checkpoint = null;
		clearCheckpointFile();
		if (run.mode === "once") {
			run.snapshot.status = "completed";
			run.snapshot.message = "AI 资料已更新到当前阅读进度";
			touch(run);
			markRunStoppedIntent(run);
			rememberLastResult(run);
			return false;
		}
		run.snapshot.status = "idle-waiting";
		run.snapshot.chapterIndex = void 0;
		run.snapshot.attempt = void 0;
		run.snapshot.nextRetryAt = void 0;
		run.snapshot.message = `后台跟随中：已同步到第 ${targetIndex + 1} 章，继续阅读新章节后自动更新（每 1 分钟检查一次）`;
		touch(run);
		await sleep(FOLLOW_IDLE_MS, signal);
		return !signal.aborted;
	}
	const result = await runAiBookUpdate({
		book,
		chapters,
		memory: currentMemory,
		targetIndex,
		policy: {
			...getAiBookUpdatePolicy(run.config),
			maxChapters: 0
		},
		signal,
		attemptChapter: ({ chapter, index, memory: attemptMemory, signal: attemptSignal }) => attemptRunChapter(run, book, chapters, chapter, attemptMemory, attemptSignal, index),
		onEvent: (event) => {
			if (run.controller.signal.aborted) return;
			if (event.type === "attempt") {
				run.snapshot.status = "running";
				run.snapshot.chapterIndex = event.index;
				run.snapshot.chapterTitle = event.chapter.title;
				run.snapshot.attempt = event.attempt;
				run.snapshot.nextAttempt = void 0;
				run.snapshot.nextRetryAt = void 0;
				run.snapshot.message = `后台更新第 ${event.index + 1} 章《${event.chapter.title}》${event.attempt > 1 ? `（第 ${event.attempt} 次尝试）` : ""}，进度 ${event.index + 1}/${targetIndex + 1} 章`;
				touch(run);
				return;
			}
			if (event.type === "success") {
				run.snapshot.processedChapters += 1;
				run.snapshot.nextRetryAt = void 0;
				touch(run);
				return;
			}
			if (event.type === "retry-wait") {
				run.snapshot.status = "waiting";
				run.snapshot.lastError = event.error;
				run.snapshot.nextAttempt = event.nextAttempt;
				run.snapshot.nextRetryAt = Date.now() + event.delayMs;
				run.snapshot.message = `第 ${event.index + 1} 章《${event.chapter.title}》失败：${shortError(event.error)}；${Math.round(event.delayMs / 1e3)} 秒后自动重试同一章（第 ${event.nextAttempt} 次尝试），不跳章`;
				touch(run);
				return;
			}
			if (event.type === "failed") {
				run.snapshot.status = "failed";
				run.snapshot.message = `第 ${event.index + 1} 章《${event.chapter.title}》更新失败，已尝试 ${event.attempts} 次后停止：${event.error}`;
				touch(run);
			}
		},
		waitForRetry: (delayMs, waitSignal) => sleep(delayMs, waitSignal)
	});
	await persistRunLedger(run).catch(() => void 0);
	if (result.outcome === "stopped" || signal.aborted) {
		run.snapshot.status = "stopped";
		run.snapshot.message = "已停止后台更新，已完成章节进度已保存，未完成章节不会跳过";
		touch(run);
		markRunStoppedIntent(run);
		rememberLastResult(run);
		return false;
	}
	if (result.outcome === "failed") {
		const message = result.error || "AI 资料更新失败";
		run.snapshot.status = "failed";
		run.snapshot.message = `后台更新已停止：${shortError(message)}（已达设定的每章最大尝试次数）`;
		run.snapshot.lastError = message;
		touch(run);
		await apiPost("/saveAiBookMemory", {
			...result.memory,
			lastError: message,
			updatedAt: Date.now()
		}).catch(() => void 0);
		markRunStoppedIntent(run);
		rememberLastResult(run);
		return false;
	}
	if (result.outcome === "completed" && run.mode === "once") {
		run.snapshot.status = "completed";
		run.snapshot.targetIndex = result.targetIndex;
		run.snapshot.message = `后台更新完成，已更新至第 ${(result.memory.processedChapterIndex ?? result.targetIndex) + 1} 章`;
		run.snapshot.lastError = void 0;
		touch(run);
		markRunStoppedIntent(run);
		rememberLastResult(run);
		log(`《${book.name}》后台更新完成`);
		return false;
	}
	if (run.mode === "follow") {
		run.snapshot.status = "idle-waiting";
		run.snapshot.message = `后台跟随中：已更新至第 ${(result.memory.processedChapterIndex ?? -1) + 1} 章，继续阅读后自动更新`;
		touch(run);
		await sleep(FOLLOW_IDLE_MS, signal);
		return !signal.aborted;
	}
	run.snapshot.status = "completed";
	touch(run);
	markRunStoppedIntent(run);
	rememberLastResult(run);
	return false;
}
async function startTask(params) {
	const bookUrl = String(params.bookUrl || "").trim();
	if (!bookUrl) throw new Error("缺少 bookUrl");
	const mode = params.mode === "follow" ? "follow" : "once";
	let release = () => void 0;
	const prevLock = startLock;
	startLock = new Promise((resolve) => {
		release = resolve;
	});
	await prevLock;
	try {
		if (activeRun && activeRun.bookUrl === bookUrl && ACTIVE_STATUSES.has(activeRun.snapshot.status)) {
			if (params.config) activeRun.config = normalizeAiBookConfig(params.config);
			const config = activeRun.config;
			updateDesiredState({
				desiredMode: mode,
				bookUrl,
				fixedTargetIndex: mode === "once" ? params.targetIndex : state.fixedTargetIndex,
				config
			});
			activeRun.mode = mode;
			if (mode === "once" && params.targetIndex != null) activeRun.fixedTargetIndex = params.targetIndex;
			if (activeRun.snapshot.status === "idle-waiting") {
				activeRun.controller.abort();
				const prev = activeRun;
				activeRun = null;
				if (prev.ledgerTimer) clearTimeout(prev.ledgerTimer);
			} else return { ...activeRun.snapshot };
		} else if (activeRun && activeRun.bookUrl !== bookUrl) {
			const prev = activeRun;
			prev.snapshot.status = "stopping";
			prev.controller.abort();
			updateDesiredState({
				desiredMode: "stopped",
				bookUrl: prev.bookUrl
			});
			activeRun = null;
			await sleep(800);
		}
		if (activeRun && ACTIVE_STATUSES.has(activeRun.snapshot.status)) {
			if (activeRun.snapshot.status !== "stopping") return { ...activeRun.snapshot };
		}
		const config = normalizeAiBookConfig(params.config || state.config);
		const snapshot = {
			bookUrl,
			bookName: activeRun?.bookUrl === bookUrl ? activeRun.snapshot.bookName : "",
			mode,
			status: "running",
			message: mode === "follow" ? "正在启动后台跟随更新..." : "正在启动后台更新...",
			processedChapters: 0,
			targetIndex: params.targetIndex ?? -1,
			startedAt: Date.now(),
			updatedAt: Date.now()
		};
		const run = {
			bookUrl,
			mode,
			fixedTargetIndex: params.targetIndex,
			config,
			controller: new AbortController(),
			snapshot,
			ledgerDoc: createEmptyAiBookUpdateLedgerDocument(),
			ledgerDirty: false,
			lastLedgerWriteAt: 0,
			ledgerTimer: null,
			checkpoint: null,
			runId: ++runCounter
		};
		run.ledgerDoc = normalizeAiBookUpdateLedgerDocument((await getReaderConfigOrEmpty()).aiBookUpdateLedgers);
		activeRun = run;
		updateDesiredState({
			desiredMode: mode,
			bookUrl,
			fixedTargetIndex: mode === "once" ? params.targetIndex : void 0,
			config
		});
		log(`启动后台任务 bookUrl=${bookUrl} mode=${mode}`);
		executeRun(run);
		return { ...run.snapshot };
	} finally {
		release();
	}
}
function stopTask(bookUrl) {
	const targetBook = bookUrl || activeRun?.bookUrl || state.bookUrl || void 0;
	if (!targetBook) return null;
	updateDesiredState({
		desiredMode: state.bookUrl === targetBook ? "stopped" : state.desiredMode,
		bookUrl: targetBook
	});
	if (activeRun && activeRun.bookUrl === targetBook) {
		activeRun.snapshot.status = "stopping";
		activeRun.snapshot.message = "正在停止后台更新，正在进行的模型请求会尽快取消...";
		touch(activeRun);
		activeRun.controller.abort();
		rememberLastResult(activeRun);
		return { ...activeRun.snapshot };
	}
	if (state.lastResults[targetBook] && ACTIVE_STATUSES.has(state.lastResults[targetBook].status)) {
		state.lastResults[targetBook] = {
			...state.lastResults[targetBook],
			status: "stopped",
			message: "后台更新已停止",
			updatedAt: Date.now()
		};
		saveState();
	}
	return state.lastResults[targetBook] ? { ...state.lastResults[targetBook] } : null;
}
function buildPublicStatus() {
	const lastByBook = { ...state.lastResults };
	if (activeRun) lastByBook[activeRun.bookUrl] = { ...activeRun.snapshot };
	return {
		ok: true,
		running: Boolean(activeRun && ACTIVE_STATUSES.has(activeRun.snapshot.status)),
		desiredMode: state.desiredMode,
		desiredBookUrl: state.bookUrl,
		lastUsername,
		task: activeRun ? { ...activeRun.snapshot } : null,
		lastByBook,
		serverTime: Date.now()
	};
}
function sendJson(res, status, body) {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(body));
}
async function ensureRunnerTokenInUserConfig() {
	for (let attempt = 1; attempt <= 5; attempt += 1) try {
		await login(true);
		const config = await getReaderConfigOrEmpty();
		const existing = typeof config.aiBookRunnerToken === "string" ? config.aiBookRunnerToken.trim() : "";
		const token = existing || secret.token || crypto.randomBytes(24).toString("hex");
		if (!secret.token || secret.token !== token) {
			secret.token = token;
			writeJsonFileAtomic(SECRET_FILE, secret);
		}
		if (existing !== token) {
			await apiPost("/saveUserConfig", {
				...config,
				aiBookRunnerToken: token
			});
			log("已将 runner 访问令牌写入 userConfig.aiBookRunnerToken");
		}
		lastUsername = secret.username;
		return;
	} catch (error) {
		logError(`初始化访问令牌失败（第 ${attempt}/5 次）`, error);
		await sleep(3e3);
	}
}
async function readBodyJson(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > 1024 * 1024) {
				reject(/* @__PURE__ */ new Error("请求体过大"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (!chunks.length) {
				resolve({});
				return;
			}
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			} catch {
				reject(/* @__PURE__ */ new Error("请求体不是合法 JSON"));
			}
		});
		req.on("error", reject);
	});
}
function createHttpServer() {
	return http.createServer(async (req, res) => {
		res.setHeader("Access-Control-Allow-Origin", "*");
		res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
		res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Runner-Token");
		res.setHeader("Access-Control-Max-Age", "86400");
		if (req.method === "OPTIONS") {
			res.writeHead(204);
			res.end();
			return;
		}
		const url = new URL(req.url || "/", "http://localhost");
		if (req.method === "GET" && url.pathname === "/health") {
			sendJson(res, 200, {
				ok: true,
				service: "reader-ai-runner",
				running: buildPublicStatus().running
			});
			return;
		}
		const provided = String(req.headers["x-runner-token"] || url.searchParams.get("token") || "");
		if (!secret.token || provided !== secret.token) {
			sendJson(res, 401, {
				ok: false,
				error: "无效的 X-Runner-Token"
			});
			return;
		}
		try {
			if (req.method === "GET" && url.pathname === "/status") {
				sendJson(res, 200, buildPublicStatus());
				return;
			}
			if (req.method === "POST" && url.pathname === "/start") {
				const body = await readBodyJson(req);
				const bookUrl = String(body.bookUrl || "").trim();
				if (!bookUrl) {
					sendJson(res, 400, {
						ok: false,
						error: "缺少 bookUrl"
					});
					return;
				}
				sendJson(res, 200, {
					ok: true,
					task: await startTask({
						bookUrl,
						mode: body.mode === "follow" ? "follow" : "once",
						targetIndex: body.targetIndex != null && Number.isFinite(Number(body.targetIndex)) ? Math.max(0, Math.trunc(Number(body.targetIndex))) : void 0,
						config: body.config && typeof body.config === "object" ? body.config : null
					})
				});
				return;
			}
			if (req.method === "POST" && url.pathname === "/stop") {
				const body = await readBodyJson(req);
				sendJson(res, 200, {
					ok: true,
					task: stopTask(body.bookUrl ? String(body.bookUrl) : void 0)
				});
				return;
			}
			sendJson(res, 404, {
				ok: false,
				error: "Not found"
			});
		} catch (error) {
			logError("处理 HTTP 请求失败", error);
			sendJson(res, 500, {
				ok: false,
				error: error.message || "内部错误"
			});
		}
	});
}
async function startRunnerService() {
	await ensureRunnerTokenInUserConfig();
	const server = createHttpServer();
	server.listen(secret.port, "0.0.0.0", () => {
		log(`后台更新服务已监听 0.0.0.0:${secret.port}`);
	});
	server.on("error", (error) => {
		logError("HTTP 服务错误", error);
	});
	const resume = () => {
		if (state.desiredMode !== "stopped" && state.bookUrl) {
			log(`恢复未完成的运行意图：mode=${state.desiredMode} bookUrl=${state.bookUrl}`);
			startTask({
				bookUrl: state.bookUrl,
				mode: state.desiredMode === "follow" ? "follow" : "once",
				targetIndex: state.fixedTargetIndex,
				config: state.config
			}).catch((error) => logError("自动恢复任务失败", error));
		}
	};
	setTimeout(resume, 2e3).unref?.();
	const shutdown = (sig) => {
		log(`收到 ${sig}，正在退出（运行意图已保留，下次启动自动续跑）`);
		if (activeRun) {
			if (activeRun.ledgerTimer) clearTimeout(activeRun.ledgerTimer);
			activeRun.controller.abort();
			persistRunLedger(activeRun).finally(() => process.exit(0));
			setTimeout(() => process.exit(0), 4e3).unref?.();
		} else process.exit(0);
	};
	process.on("SIGTERM", () => shutdown("SIGTERM"));
	process.on("SIGINT", () => shutdown("SIGINT"));
}
if (process.env.READER_AI_RUNNER_IMPORT_ONLY !== "1") startRunnerService().catch((error) => {
	logError("服务启动失败", error);
	process.exit(1);
});
//#endregion
export { startRunnerService };
