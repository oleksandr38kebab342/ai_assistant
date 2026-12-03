import { z } from 'zod';
import { SOURCE_TYPES } from '../knowledge/types.js';

export function chatRequestSchema(maxChars: number) {
  return z.object({
    message: z
      .string()
      .transform((s) => s.trim())
      .pipe(z.string().min(1, 'message is empty').max(maxChars, `message is longer than ${maxChars} characters`)),
    conversation_id: z.uuid().optional(),
  });
}

export function searchRequestSchema(maxChars: number) {
  return z.object({
    query: z
      .string()
      .transform((s) => s.trim())
      .pipe(z.string().min(1, 'query is empty').max(maxChars, `query is longer than ${maxChars} characters`)),
    top_k: z.number().int().min(1).max(20).optional(),
    source_types: z.array(z.enum(SOURCE_TYPES)).optional(),
    language: z.string().min(2).max(8).optional(),
  });
}

export interface SourceDto {
  title: string;
  url: string;
}

export interface ChatResponse {
  answer: string;
  conversation_id: string;
  sources: SourceDto[];
}
