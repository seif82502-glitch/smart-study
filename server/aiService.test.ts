import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTutorSystemInstruction } from './aiService.ts';

test('tutor answers generally and discloses when verified curriculum text is unavailable', () => {
  const instruction = buildTutorSystemInstruction({
    hasVerifiedSources: false,
    language: 'en',
  });

  assert.match(instruction, /Do not refuse the question/);
  assert.match(instruction, /helpful general educational guidance/);
  assert.match(instruction, /not been verified against the selected Egyptian textbook or curriculum/);
  assert.match(instruction, /Do not claim official curriculum alignment/);
});

test('tutor grounds curriculum claims in verified sources when available', () => {
  const instruction = buildTutorSystemInstruction({
    hasVerifiedSources: true,
    language: 'ar',
  });

  assert.match(instruction, /Use the verified Egyptian textbook and lesson passages/);
  assert.match(instruction, /clear Modern Standard Arabic/);
  assert.doesNotMatch(instruction, /Do not refuse the question/);
});
