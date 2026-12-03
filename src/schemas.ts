/**
 * JSON Schemas sent as `response_format`, and readers for what comes back.
 *
 * SubQ's structured outputs require a root object, every property listed in
 * `required`, and `additionalProperties: false` on every object
 * (https://docs.subq.ai/using-the-api/structured-outputs/). The `object` helper
 * applies the last two rules so no schema can forget them.
 */
import type {
  CanaryAnswer,
  Evidence,
  Finding,
  Mutant,
  Severity,
  StateMachine,
  Transition,
} from "./types.ts";

type JsonSchema = Record<string, unknown>;

const object = (properties: Record<string, JsonSchema>): JsonSchema => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const string = (description: string): JsonSchema => ({ type: "string", description });
const integer = (description: string): JsonSchema => ({ type: "integer", description });
const array = (items: JsonSchema): JsonSchema => ({ type: "array", items });

const QUOTE = string(
  "Verbatim text of the cited line, or of up to three consecutive lines, without the line-number prefix.",
);
const SEVERITY: JsonSchema = { type: "string", enum: ["high", "medium", "low"] };

/** How a citation's file and line are described, which depends on where the model reads the code. */
interface CitationWording {
  file: string;
  line: string;
}

/** For a model that reads the packed bundle. */
const BUNDLE_WORDING: CitationWording = {
  file: "File path exactly as written in the FILE header.",
  line: "Line number taken from the prefix before the | character.",
};

/** For an agent that reads the same files from disk. */
const FILES_WORDING: CitationWording = {
  file: "File path relative to the working directory.",
  line: "Line number in that file, as the Read tool shows it.",
};

function buildSchemas(wording: CitationWording) {
  const FILE = string(wording.file);
  const LINE = integer(wording.line);

  const evidence = object({
    file: FILE,
    line: LINE,
    quote: QUOTE,
    role: string('What this location shows, for example "the convention" or "the violation".'),
  });

  const finding = object({
    title: string("One sentence that states the defect."),
    category: string("Short kebab-case label for the kind of finding."),
    severity: SEVERITY,
    explanation: string("Why this is a problem and how the cited locations relate."),
    evidence: array(evidence),
    suggested_fix: string("The smallest change that would resolve it."),
  });

  const transition = object({
    from: string("State before the transition."),
    to: string("State after the transition."),
    trigger: string("What causes the transition."),
    file: FILE,
    line: LINE,
    quote: QUOTE,
  });

  const mutant = object({
    file: FILE,
    line: LINE,
    original: string("Exact current source text to replace, copied verbatim without the line-number prefix."),
    mutant: string("Replacement text for `original`."),
    why_survives: string("Why no existing test fails after the change."),
    nearest_test_file: string("Path of the closest existing test, or an empty string when there is none."),
    nearest_test_line: integer("Line of the closest existing test, or 0 when there is none."),
    missing_assertion: string("The assertion that would catch this change."),
    severity: SEVERITY,
  });

  return {
    findings: { name: "findings", schema: object({ findings: array(finding) }) },
    "state-machines": {
      name: "state_machines",
      schema: object({
        machines: array(
          object({
            entity: string("The thing whose lifecycle this describes."),
            states: array({ type: "string" }),
            transitions: array(transition),
          }),
        ),
        findings: array(finding),
      }),
    },
    mutants: { name: "mutants", schema: object({ mutants: array(mutant) }) },
    canaries: {
      name: "canaries",
      schema: object({
        canaries: array(object({ name: string("Marker name."), value: string("Marker value.") })),
      }),
    },
  };
}

/** Schemas for a model that reads the bundle. */
export const SCHEMAS = buildSchemas(BUNDLE_WORDING);
/** The same schemas for an agent that reads files from disk. Only the file and line descriptions differ. */
export const AGENT_SCHEMAS = buildSchemas(FILES_WORDING);

export type PassKind = keyof typeof SCHEMAS;

// Readers. Strict structured output should already match the schema, but model
// output is untrusted, so each reader checks the fields it hands on.

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const whole = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
const severity = (value: unknown): Severity =>
  value === "high" || value === "medium" || value === "low" ? value : "low";

function list<T>(value: unknown, read: (item: Record<string, unknown>) => T): T[] {
  return Array.isArray(value) ? value.filter(isRecord).map(read) : [];
}

const readEvidence = (raw: Record<string, unknown>): Evidence => ({
  file: text(raw.file),
  line: whole(raw.line),
  quote: text(raw.quote),
  role: text(raw.role),
});

const readFinding = (raw: Record<string, unknown>): Finding => ({
  title: text(raw.title),
  category: text(raw.category),
  severity: severity(raw.severity),
  explanation: text(raw.explanation),
  evidence: list(raw.evidence, readEvidence),
  suggested_fix: text(raw.suggested_fix),
});

const readTransition = (raw: Record<string, unknown>): Transition => ({
  from: text(raw.from),
  to: text(raw.to),
  trigger: text(raw.trigger),
  file: text(raw.file),
  line: whole(raw.line),
  quote: text(raw.quote),
});

const readMachine = (raw: Record<string, unknown>): StateMachine => ({
  entity: text(raw.entity),
  states: Array.isArray(raw.states) ? raw.states.map(text) : [],
  transitions: list(raw.transitions, readTransition),
});

const readMutant = (raw: Record<string, unknown>): Mutant => ({
  file: text(raw.file),
  line: whole(raw.line),
  original: text(raw.original),
  mutant: text(raw.mutant),
  why_survives: text(raw.why_survives),
  nearest_test_file: text(raw.nearest_test_file),
  nearest_test_line: whole(raw.nearest_test_line),
  missing_assertion: text(raw.missing_assertion),
  severity: severity(raw.severity),
});

export interface ParsedAnswer {
  findings: Finding[];
  machines: StateMachine[];
  mutants: Mutant[];
  canaries: CanaryAnswer[];
}

/** Parses the JSON string from `choices[0].message.content`. Throws when it is not a JSON object. */
export function parseAnswer(content: string): ParsedAnswer {
  const data: unknown = JSON.parse(content);
  if (!isRecord(data)) throw new Error("The model's answer is not a JSON object.");
  return {
    findings: list(data.findings, readFinding),
    machines: list(data.machines, readMachine),
    mutants: list(data.mutants, readMutant),
    canaries: list(data.canaries, (raw) => ({ name: text(raw.name), value: text(raw.value) })),
  };
}
