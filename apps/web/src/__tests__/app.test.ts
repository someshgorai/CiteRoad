import { describe, expect, it } from 'vitest';
import { APP_META } from '../meta';

describe('APP_META', () => {
  it('exposes the CiteRoad title and tagline', () => {
    expect(APP_META.name).toBe('CiteRoad');
    expect(APP_META.tagline).toBe('Every answer, cited to the page.');
  });
});
