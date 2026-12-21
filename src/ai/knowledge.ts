/**
 * Знания ВИШбота для ВИШ AI (решение 192): то, что можно отдать второму боту
 * без расписания. ВИШ AI живёт на другом сервере и забирает это по закрытому
 * адресу GET /ai/knowledge с ключом AI_KNOWLEDGE_KEY.
 *
 * Что отдаём:
 *  • преподаватели — ФИО, должность и степень (страница вебинаров) и ФИО из
 *    справочника портала. Кто что ведёт, у каких групп и когда — это уже
 *    расписание, его здесь нет;
 *  • база «вопрос → ответ» болталки (CHAT_QA_DB) — только текст: гифки и
 *    стикеры работают лишь у этого бота, от них остаётся подпись.
 *
 * Чего нет: расписания, сессии, пересдач, реестра студентов, людей из болталки.
 */
import type { QaEntry } from "../chat/qa.js";
import type { TeacherRef } from "../portal/teachers.js";
import type { WebinarTeacher } from "../portal/webinars.js";

export interface AiKnowledgeTeacher {
  name: string;
  position: string | null;
  degree: string | null;
}

export interface AiKnowledgeQa {
  questions: string[];
  answer: string;
  hint: string | null;
}

export interface AiKnowledge {
  updatedAt: string;
  teachers: AiKnowledgeTeacher[];
  qa: AiKnowledgeQa[];
}

/** Потолки, чтобы ответ не разросся: всё это ВИШ AI кладёт в промпт. */
export const AI_KNOWLEDGE_MAX_TEACHERS = 800;
export const AI_KNOWLEDGE_MAX_QA = 500;

function key(name: string): string {
  return name.toLowerCase().replace(/ё/g, "е").replace(/[^a-zа-я]+/g, " ").trim();
}

export function buildAiKnowledge(input: { webinarTeachers: Pick<WebinarTeacher, "name" | "position" | "degree">[]; directory: TeacherRef[]; qa: QaEntry[]; now?: Date }): AiKnowledge {
  const teachers = new Map<string, AiKnowledgeTeacher>();
  // Сначала вебинары: у них есть должность и степень.
  for (const t of input.webinarTeachers) {
    const name = t.name.trim();
    if (!name || teachers.has(key(name))) continue;
    teachers.set(key(name), { name, position: t.position?.trim() || null, degree: t.degree?.trim() || null });
  }
  for (const t of input.directory) {
    const name = t.name.trim();
    if (!name || teachers.has(key(name))) continue;
    teachers.set(key(name), { name, position: null, degree: null });
  }
  const qa: AiKnowledgeQa[] = [];
  for (const e of input.qa) {
    const answer = e.answer.trim();
    if (!answer) continue; // гифка без подписи: тексту нечего сказать
    const questions = e.questions.map((q) => q.trim()).filter(Boolean);
    if (!questions.length) continue;
    qa.push({ questions, answer, hint: e.hint });
    if (qa.length >= AI_KNOWLEDGE_MAX_QA) break;
  }
  return {
    updatedAt: (input.now ?? new Date()).toISOString(),
    teachers: [...teachers.values()].sort((a, b) => a.name.localeCompare(b.name, "ru")).slice(0, AI_KNOWLEDGE_MAX_TEACHERS),
    qa,
  };
}
