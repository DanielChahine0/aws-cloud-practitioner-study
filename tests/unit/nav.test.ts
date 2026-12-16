import { describe, expect, it } from 'vitest';
import type { ModuleMeta } from '../../schemas/chunks.ts';
import { neighbors, up } from '../../src/app/nav.ts';

const lesson = (n: number, slug: string) => ({
  n,
  slug,
  title: `Title of ${slug}`,
  concepts: [],
  minutes: 1,
  checkConcepts: 0,
});
const MODULES: ModuleMeta[] = [
  {
    n: 1,
    slug: 'one',
    title: 'Module 1: One',
    short: 'One',
    chunk: 'content/m01.aaaaaaaa.json',
    lessons: [lesson(1, 'a'), lesson(2, 'b')],
  },
  {
    n: 2,
    slug: 'two',
    title: 'Module 2: Two',
    short: 'Two',
    chunk: 'content/m02.bbbbbbbb.json',
    lessons: [lesson(1, 'c')],
  },
];

describe('neighbors', () => {
  it('walks every lesson in order and crosses module boundaries', () => {
    expect(neighbors(MODULES, 1, 'a')).toEqual({
      prev: null,
      next: { module: 1, slug: 'b', title: 'Title of b' },
    });
    expect(neighbors(MODULES, 1, 'b')).toEqual({
      prev: { module: 1, slug: 'a', title: 'Title of a' },
      next: { module: 2, slug: 'c', title: 'Title of c' },
    });
    expect(neighbors(MODULES, 2, 'c')).toEqual({
      prev: { module: 1, slug: 'b', title: 'Title of b' },
      next: null,
    });
  });

  it('has no neighbors for an unknown lesson', () => {
    expect(neighbors(MODULES, 2, 'a')).toEqual({ prev: null, next: null });
  });
});

describe('up', () => {
  it('goes one level up from every route', () => {
    expect(up({ kind: 'lesson', module: 3, slug: 'aws-lambda', anchor: 'x' })).toEqual({
      kind: 'module',
      module: 3,
    });
    expect(up({ kind: 'module', module: 3 })).toEqual({ kind: 'home' });
    expect(up({ kind: 'mission', id: 'mission-00' })).toEqual({ kind: 'missions' });
    expect(up({ kind: 'missions' })).toEqual({ kind: 'home' });
    expect(up({ kind: 'not-found', hash: '#/x' })).toEqual({ kind: 'home' });
    expect(up({ kind: 'home' })).toBeNull();
  });

  it('goes from a lesson check to its lesson, and from a module quiz to its module', () => {
    expect(up({ kind: 'check', module: 3, slug: 'aws-lambda' })).toEqual({
      kind: 'lesson',
      module: 3,
      slug: 'aws-lambda',
      anchor: null,
    });
    expect(up({ kind: 'quiz', module: 3 })).toEqual({ kind: 'module', module: 3 });
  });

  it('goes from a lab to its module', () => {
    expect(up({ kind: 'lab', module: 3, id: 'lab-m03-pick-the-compute' })).toEqual({
      kind: 'module',
      module: 3,
    });
  });

  it('goes from a review to Home', () => {
    expect(up({ kind: 'review' })).toEqual({ kind: 'home' });
  });

  it('goes from the lightning round to Home', () => {
    expect(up({ kind: 'lightning' })).toEqual({ kind: 'home' });
  });

  it('goes from the daily incident to Home', () => {
    expect(up({ kind: 'incident' })).toEqual({ kind: 'home' });
  });

  it('goes from a boss or a module focus quiz to its module, from a mock to the mock list, else Home', () => {
    expect(up({ kind: 'boss', module: 5 })).toEqual({ kind: 'module', module: 5 });
    expect(up({ kind: 'focus', scope: 'm05' })).toEqual({ kind: 'module', module: 5 });
    expect(up({ kind: 'focus', scope: '2.3' })).toEqual({ kind: 'home' });
    expect(up({ kind: 'mock', form: 'a' })).toEqual({ kind: 'mocks' });
    expect(up({ kind: 'mocks' })).toEqual({ kind: 'home' });
    expect(up({ kind: 'results', sid: '01JA0000000000000000000000' })).toEqual({ kind: 'home' });
  });
});

describe('up from the capstone', () => {
  it('goes from a decision to the project, and from the project to Home', () => {
    expect(up({ kind: 'decision', module: 3 })).toEqual({ kind: 'project' });
    expect(up({ kind: 'project' })).toEqual({ kind: 'home' });
  });
});

describe('up from the admin page', () => {
  it('goes Home', () => {
    expect(up({ kind: 'admin' })).toEqual({ kind: 'home' });
  });
});

describe('up from Profile', () => {
  it('goes Home', () => {
    expect(up({ kind: 'profile' })).toEqual({ kind: 'home' });
  });
});
