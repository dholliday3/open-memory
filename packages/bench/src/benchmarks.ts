import type { CompleteRequest, Model } from "./model.js";
import { type Conversation, multiAnswerF1, type Question, type Session, tokenF1 } from "./qa.js";

/**
 * What a system puts in front of the answering model: the raw history (as the benchmark formats it) or
 * notes taken from it.
 */
export interface Context {
  kind: "history" | "notes";
  text: string;
}

export interface AnswerRequest {
  request: CompleteRequest;
  /** Turns the model's reply into the prediction that gets scored. */
  prediction(reply: string): string;
}

export interface QaBenchmark {
  name: string;
  conversations: Conversation[];
  categories: readonly string[];
  /** The history formatted as the benchmark's own code formats it. */
  formatHistory(sessions: Session[]): string;
  answer(
    conversation: Conversation,
    question: Question,
    context: Context,
    random: () => number,
  ): AnswerRequest;
  /** Whether `score` calls a judge model. */
  judged: boolean;
  score(
    question: Question,
    prediction: string,
    judge?: Model,
  ): Promise<{ score: number; judgeReply?: string }>;
  /** What the report should say about how this adapter differs from the official code. */
  notes: string[];
}

// ---------------------------------------------------------------------------------------------- LoCoMo

const LOCOMO_CATEGORIES: Record<number, string> = {
  1: "multi-hop",
  2: "temporal",
  3: "open-domain",
  4: "single-hop",
  5: "adversarial",
};

const CONV_START_PROMPT =
  "Below is a conversation between two people: {} and {}. The conversation takes place over multiple days and the date of each conversation is wriiten at the beginning of the conversation.\n\n";
const QA_PROMPT =
  "\nBased on the above context, write an answer in the form of a short phrase for the following question. Answer with exact words from the context whenever possible.\n\nQuestion: {} Short answer:\n";
const QA_PROMPT_CAT_5 =
  "\nBased on the above context, answer the following question.\n\nQuestion: {} Short answer:\n";
const NOT_MENTIONED = "Not mentioned in the conversation";

const fill = (template: string, ...values: string[]) => {
  let i = 0;
  return template.replace(/\{\}/g, () => values[i++] ?? "");
};

interface LocomoTurn {
  speaker: string;
  text: string;
  blip_caption?: string;
}
interface LocomoSample {
  sample_id: string;
  conversation: Record<string, unknown> & { speaker_a: string; speaker_b: string };
  qa: Array<{ question: string; answer?: string | number; adversarial_answer?: string; category: number }>;
}

/** LoCoMo (snap-research/locomo): 10 long conversations between two people, about 200 questions each. */
export function locomo(json: string): QaBenchmark {
  const samples = JSON.parse(json) as LocomoSample[];
  if (!Array.isArray(samples)) throw new Error("LoCoMo: expected an array of samples.");
  const speakers = new Map<string, [string, string]>();
  const conversations: Conversation[] = samples.map((s) => {
    const c = s.conversation;
    speakers.set(s.sample_id, [c.speaker_a, c.speaker_b]);
    const numbers = Object.keys(c)
      .map((k) => /^session_(\d+)$/.exec(k)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
    const sessions: Session[] = numbers.map((n) => ({
      id: `session_${n}`,
      date: String(c[`session_${n}_date_time`] ?? ""),
      turns: (c[`session_${n}`] as LocomoTurn[]).map((t) => ({
        speaker: t.speaker,
        text: t.text,
        ...(t.blip_caption ? { caption: t.blip_caption } : {}),
      })),
    }));
    const questions: Question[] = s.qa.map((q, i) => ({
      id: `${s.sample_id}-q${i}`,
      question: q.question,
      answer: q.category === 5 ? NOT_MENTIONED : String(q.answer ?? ""),
      category: LOCOMO_CATEGORIES[q.category] ?? String(q.category),
      ...(q.category === 5
        ? { abstain: true, distractor: q.adversarial_answer ?? String(q.answer ?? "") }
        : {}),
    }));
    return { id: s.sample_id, sessions, questions };
  });

  // Same layout as get_input_context in the official gpt_utils.py: newest session first, each
  // session's turns in order, a caption after the turn that shared it, and "\n\n" per session at the end.
  const formatHistory = (sessions: Session[]) => {
    let conv = "";
    for (const s of sessions) {
      conv += "\n\n";
      const turns = s.turns
        .map((t) => `${t.speaker} said, "${t.text}"\n${t.caption ? ` and shared ${t.caption}.` : ""}\n`)
        .join("");
      conv = `DATE: ${s.date}\nCONVERSATION:\n${turns}${conv}`;
    }
    return conv;
  };

  return {
    name: "locomo",
    conversations,
    categories: Object.values(LOCOMO_CATEGORIES),
    formatHistory,
    answer(conversation, q, context, random) {
      const [a, b] = speakers.get(conversation.id) ?? ["A", "B"];
      const start = fill(CONV_START_PROMPT, a, b);
      const body =
        context.kind === "notes" ? `Notes taken from the conversation:\n${context.text}` : context.text;
      if (q.category === "adversarial") {
        const aFirst = random() < 0.5;
        const options = aFirst
          ? { a: NOT_MENTIONED, b: q.distractor ?? "" }
          : { a: q.distractor ?? "", b: NOT_MENTIONED };
        const question = `${q.question} Select the correct answer: (a) ${options.a} (b) ${options.b}. `;
        return {
          request: { prompt: `${start}${body}\n\n${fill(QA_PROMPT_CAT_5, question)}`, maxTokens: 32 },
          prediction: (reply) => {
            const r = reply.trim().toLowerCase();
            if (r.length === 1) return r.includes("a") ? options.a : options.b;
            if (r.length === 3) return r.includes("(a)") ? options.a : options.b;
            return r;
          },
        };
      }
      const question =
        q.category === "temporal"
          ? `${q.question} Use DATE of CONVERSATION to answer with an approximate date.`
          : q.question;
      return {
        request: { prompt: `${start}${body}\n\n${fill(QA_PROMPT, question)}`, maxTokens: 32 },
        prediction: (reply) => reply.trim(),
      };
    },
    judged: false,
    async score(q, prediction) {
      if (q.category === "adversarial") {
        const p = prediction.toLowerCase();
        return { score: p.includes("no information available") || p.includes("not mentioned") ? 1 : 0 };
      }
      if (q.category === "multi-hop") return { score: multiAnswerF1(prediction, q.answer) };
      const truth = q.category === "open-domain" ? (q.answer.split(";")[0] ?? "").trim() : q.answer;
      return { score: tokenF1(prediction, truth) };
    },
    notes: [
      "Prompts and scoring follow snap-research/locomo (gpt_utils.py, task_eval/evaluation.py) with one question per call.",
      "The full-history prompt follows the official get_input_context layout (newest session first) but gives the whole history; the official script fills a 16k-token window from the oldest session and drops the newer sessions that don't fit.",
      "Words are stemmed with the original Porter algorithm; NLTK's default adds a few extensions, so rare words can differ.",
    ],
  };
}

// ----------------------------------------------------------------------------------------- LongMemEval

interface LmeInstance {
  question_id: string;
  question_type: string;
  question: string;
  answer: string | number;
  question_date: string;
  haystack_session_ids: string[];
  haystack_dates: string[];
  haystack_sessions: Array<Array<{ role: string; content: string }>>;
}

const LME_HISTORY =
  "I will give you several history chats between you and a user. Please answer the question based on the relevant chat history.\n\n\nHistory Chats:\n\n{}\n\nCurrent Date: {}\nQuestion: {}\nAnswer:";
const LME_FACTS =
  "I will give you several facts extracted from history chats between you and a user. Please answer the question based on the relevant facts.\n\n\nHistory Chats:\n\n{}\n\nCurrent Date: {}\nQuestion: {}\nAnswer:";

const LME_TYPES = [
  "single-session-user",
  "single-session-assistant",
  "single-session-preference",
  "multi-session",
  "knowledge-update",
  "temporal-reasoning",
  "abstention",
] as const;

/** The official judge prompt for a question (LongMemEval's src/evaluation/evaluate_qa.py). */
export function longMemEvalJudgePrompt(
  task: string,
  question: string,
  answer: string,
  response: string,
  abstention: boolean,
) {
  const head =
    "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. ";
  if (abstention)
    return fill(
      "I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: {}\n\nExplanation: {}\n\nModel Response: {}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.",
      question,
      answer,
      response,
    );
  switch (task) {
    case "single-session-user":
    case "single-session-assistant":
    case "multi-session":
      return fill(
        `${head}\n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.`,
        question,
        answer,
        response,
      );
    case "temporal-reasoning":
      return fill(
        `${head}In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.`,
        question,
        answer,
        response,
      );
    case "knowledge-update":
      return fill(
        "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.",
        question,
        answer,
        response,
      );
    case "single-session-preference":
      return fill(
        "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: {}\n\nRubric: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.",
        question,
        answer,
        response,
      );
    default:
      throw new Error(`LongMemEval: no judge prompt for question type ${task}.`);
  }
}

/** LongMemEval S (xiaowu0162/longmemeval-cleaned): 500 questions, each over its own ~40-session history. */
export function longMemEval(json: string): QaBenchmark {
  const instances = JSON.parse(json) as LmeInstance[];
  if (!Array.isArray(instances)) throw new Error("LongMemEval: expected an array of instances.");
  const types = new Map<string, string>();
  const conversations: Conversation[] = instances.map((x) => {
    const abstain = x.question_id.endsWith("_abs");
    types.set(x.question_id, x.question_type);
    return {
      id: x.question_id,
      // run_generation.py sorts the sessions by their date string before numbering them; so do we.
      sessions: x.haystack_sessions
        .map((turns, i) => ({
          id: x.haystack_session_ids[i] ?? `s${i}`,
          date: x.haystack_dates[i] ?? "",
          turns: turns.map((t) => ({ speaker: t.role, text: t.content })),
        }))
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
      questions: [
        {
          id: x.question_id,
          question: x.question,
          answer: String(x.answer),
          category: abstain ? "abstention" : x.question_type,
          date: x.question_date,
          ...(abstain ? { abstain: true } : {}),
        },
      ],
    };
  });

  const formatHistory = (sessions: Session[]) =>
    sessions
      .map(
        (s, i) =>
          `\n### Session ${i + 1}:\nSession Date: ${s.date}\nSession Content:\n${s.turns.map((t) => `\n\n${t.speaker}: ${t.text.trim()}`).join("")}\n`,
      )
      .join("");

  return {
    name: "longmemeval-s",
    conversations,
    categories: LME_TYPES,
    formatHistory,
    answer(_conversation, q, context) {
      const template = context.kind === "notes" ? LME_FACTS : LME_HISTORY;
      return {
        request: { prompt: fill(template, context.text, q.date ?? "", q.question), maxTokens: 500 },
        prediction: (reply) => reply.trim(),
      };
    },
    judged: true,
    async score(q, prediction, judge) {
      if (!judge) throw new Error("LongMemEval needs a judge model.");
      const task = types.get(q.id) ?? q.category;
      const prompt = longMemEvalJudgePrompt(task, q.question, q.answer, prediction, q.abstain === true);
      const reply = await judge.complete({ prompt, maxTokens: 10 });
      return { score: reply.text.toLowerCase().includes("yes") ? 1 : 0, judgeReply: reply.text };
    },
    notes: [
      "Prompts follow LongMemEval's run_generation.py (no chain of thought, full history, or the facts variant for notes) and the judge prompts follow evaluate_qa.py.",
      "Abstention questions (ids ending _abs) are scored with the abstention judge prompt and reported as their own category.",
    ],
  };
}
