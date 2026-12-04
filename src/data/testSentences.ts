import type { TestSentenceCase } from '../types/translator.ts';
import sentencesJson from '../../test_set/sentences.json';

export const TEST_SENTENCES: TestSentenceCase[] = sentencesJson as TestSentenceCase[];
