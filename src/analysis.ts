import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { AnalysisStore, type CalendarItem, type MessageAnalysis, type TodoItem } from "./store.js";

/** Part of every saved answer's key. Changing it pays for all messages again and mixes up unticked calendar items. */
export const ANALYZER_VERSION = "family-wilma-v1-2026-09-14";
export const SONNET_MODEL = "claude-sonnet-5-6";

const ANALYSIS_SCHEMA = {
  type: "object",
  properties: {
    calendarItems: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          time: { anyOf: [{ type: "string" }, { type: "null" }] },
          endDate: {
            anyOf: [
              { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
              { type: "null" },
            ],
          },
          description: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
        required: ["title", "date", "time", "endDate", "description"],
        additionalProperties: false,
      },
    },
    hasOtherContent: { type: "boolean" },
    summary: { type: "string" },
    todos: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          deadline: { anyOf: [{ type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, { type: "null" }] },
        },
        required: ["title", "deadline"],
        additionalProperties: false,
      },
    },
  },
  required: ["calendarItems", "hasOtherContent", "summary", "todos"],
  additionalProperties: false,
} as const;

const ANALYSIS_OUTPUT_FORMAT = jsonSchemaOutputFormat(ANALYSIS_SCHEMA);

export const ANALYSIS_INSTRUCTIONS = [
  "You extract calendar-worthy facts from Finnish school/daycare Wilma messages for a parent.",
  "Return JSON matching: {\"calendarItems\":[{\"title\":string,\"date\":\"YYYY-MM-DD\",\"time\":string|null,\"endDate\":\"YYYY-MM-DD\"|null,\"description\":string|null}],\"hasOtherContent\":boolean,\"summary\":string,\"todos\":[{\"title\":string,\"deadline\":\"YYYY-MM-DD\"|null}]}.",
  "hasOtherContent is true whenever meaningful information would be lost if the parent saw only the calendar items. When uncertain, use true.",
  "Do not invent dates. Resolve relative dates using the message sent date where possible; otherwise omit that calendar item.",
  "List what the child takes part in or must do: exams, trips, class events, changed school hours, days off, parents' evenings, and forms or gear to bring. When you cannot tell whether a school date concerns the child, list it.",
  "Leave these out of calendarItems, and set hasOtherContent to true when you leave any out:",
  "- open events and optional leisure the message only advertises: public concerts, youth centre hours, holiday camps, open sports sessions, new hobby groups. A concert or event the child's class goes to or performs in is listed.",
  "- courses, lectures and surveys for parents, and their sign-up dates.",
  "- sign-up, application and audition dates for something optional.",
  "- hobby or music group timetables that cover several groups, when the message does not say which group is the child's.",
  "- staff changes and absences, closures of a library or office, and tests or changes of public systems.",
  "summary is one short Finnish sentence, at most about 100 characters, with the point of the message for this family. Do not repeat the child's name or the sender.",
  "todos lists what the parent or the child must actively do: answer, return a form, pay, book a time, bring gear. Write each title as a short Finnish instruction that is clear without the message, for example \"Palauta retkilupa\".",
  "deadline is the last day to do it, or the day the thing is needed. Use null when the message gives none; never guess one.",
  "Do not list as todos: only attending something, reading the message, or anything optional. Mention an optional offer in the summary instead. Use an empty list when nothing must be done.",
];

export interface AnalyzableMessage {
  sourceType?: "message" | "notice";
  accountId: string;
  studentNumber: string;
  child: string;
  messageId: number;
  subject: string;
  sender: string;
  sentAt: Date;
  content: string;
  analysisAliases?: AnalyzableMessage[];
  logicalMessageId?: string;
  logicalSentDate?: string;
}

function isDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Turns the free-text time an analysis gives ("18.00", "klo 8:30", "18:00–19:30")
 * into the HH:MM start (and end) Google needs. Anything else is null, so the
 * item becomes an all-day event instead of stopping the calendar sync.
 */
export function normaliseTime(value: string | null | undefined): { time: string; endTime: string | null } | null {
  if (!value) return null;
  const match = /^(?:klo|kello)?\s*(\d{1,2})(?:[.:](\d{2}))?(?:\s*[-–—]\s*(\d{1,2})(?:[.:](\d{2}))?)?$/i
    .exec(value.trim());
  if (!match) return null;
  const clock = (hours: string, minutes = "00") =>
    Number(hours) < 24 && Number(minutes) < 60 ? `${hours.padStart(2, "0")}:${minutes}` : null;
  const time = clock(match[1]!, match[2]);
  if (!time) return null;
  const endTime = match[3] ? clock(match[3], match[4]) : null;
  return { time, endTime: endTime && endTime > time ? endTime : null };
}

/** Absent in answers from before the front page needed them, and in batches sent before that. */
export function parseTodos(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) throw new Error("analysis todos was not an array");
  return value.map((entry) => {
    const item = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const title = nullableString(item.title);
    if (!title) throw new Error("todo needs a title");
    return { title, deadline: isDate(item.deadline) ? item.deadline : null };
  });
}

export function parseAnalysis(value: unknown): MessageAnalysis {
  if (!value || typeof value !== "object") throw new Error("analysis was not an object");
  const object = value as Record<string, unknown>;
  if (!Array.isArray(object.calendarItems)) throw new Error("analysis calendarItems was not an array");
  const calendarItems: CalendarItem[] = object.calendarItems.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error("calendar item was not an object");
    const item = entry as Record<string, unknown>;
    const title = typeof item.title === "string" ? item.title.trim() : "";
    if (!title || !isDate(item.date)) throw new Error("calendar item needs title and YYYY-MM-DD date");
    return {
      title,
      date: item.date,
      time: nullableString(item.time),
      endDate: isDate(item.endDate) ? item.endDate : null,
      description: nullableString(item.description),
    };
  });
  const summary = nullableString(object.summary);
  return {
    calendarItems,
    hasOtherContent: object.hasOtherContent !== false,
    ...(summary ? { summary } : {}),
    ...(object.todos === undefined ? {} : { todos: parseTodos(object.todos) }),
  };
}

export function analysisIdentity(message: AnalyzableMessage) {
  if (message.logicalMessageId && message.logicalSentDate) {
    return {
      accountId: "logical-message",
      studentNumber: message.logicalMessageId,
      messageId: 0,
      content: [message.logicalSentDate, message.subject, message.sender, message.content].join("\n\n"),
      analyzerVersion: ANALYZER_VERSION,
    };
  }
  return {
    accountId: message.sourceType === "notice" ? `${message.accountId}:notice` : message.accountId,
    studentNumber: message.studentNumber,
    messageId: message.messageId,
    content: [message.subject, message.sender, message.sentAt.toISOString(), message.content].join("\n\n"),
    analyzerVersion: ANALYZER_VERSION,
  };
}

export function analysisIdentities(message: AnalyzableMessage) {
  return [message, ...(message.analysisAliases ?? [])].map(analysisIdentity);
}

function prompt(message: AnalyzableMessage) {
  return {
    model: SONNET_MODEL,
    // The model always thinks first, and the thinking counts towards this limit.
    max_tokens: 16_000,
    system: ANALYSIS_INSTRUCTIONS.join("\n"),
    messages: [{
      role: "user" as const,
      content: [
        `Child: ${message.child}`,
        `Sent: ${message.sentAt.toISOString()}`,
        `Subject: ${message.subject}`,
        `Sender: ${message.sender}`,
        "Message:",
        message.content,
      ].join("\n"),
    }],
  };
}

/** A refused, cut-off or off-schema answer still arrives as a success, so only a finished one is used. */
export function assertFinished(stopReason: string | null): void {
  if (stopReason !== "end_turn") throw new Error(`Analysis answer was not finished: ${stopReason}`);
}

export function batchAnalysisRequest(message: AnalyzableMessage): Anthropic.MessageCreateParamsNonStreaming {
  return {
    ...prompt(message),
    output_config: {
      effort: "medium",
      format: { type: "json_schema", schema: ANALYSIS_SCHEMA },
    },
  };
}

export class MessageAnalyzer {
  private readonly anthropic: Anthropic | null;

  constructor(apiKey: string | null, private readonly store: AnalysisStore, anthropic?: Anthropic) {
    this.anthropic = anthropic ?? (apiKey ? new Anthropic({ apiKey }) : null);
  }

  cached(message: AnalyzableMessage): MessageAnalysis | null {
    const identities = analysisIdentities(message);
    for (const [index, identity] of identities.entries()) {
      const cached = this.store.get(identity);
      if (cached) {
        if (index > 0) this.store.put(identities[0]!, cached);
        return cached;
      }
    }
    return null;
  }

  async analyze(message: AnalyzableMessage): Promise<{ analysis: MessageAnalysis; cached: boolean }> {
    const cacheIdentity = analysisIdentity(message);
    const cached = this.cached(message);
    if (cached) return { analysis: cached, cached: true };

    if (!this.anthropic) throw new Error("Anthropic analysis is disabled");
    const response = await this.anthropic.messages.parse({
      ...prompt(message),
      output_config: { effort: "medium", format: ANALYSIS_OUTPUT_FORMAT },
    });
    assertFinished(response.stop_reason);
    const analysis = parseAnalysis(response.parsed_output);
    this.store.put(cacheIdentity, analysis);
    return { analysis, cached: false };
  }
}
