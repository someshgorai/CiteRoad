import { describe, expect, it } from 'vitest';
import { chunkDocument, countChunkTokens } from '../index.js';

describe('chunkDocument (pure chunker)', () => {
  it('starts a new chunk at each clause number matching ^\\d+(\\.\\d+)+ and tracks clauseNumber', () => {
    const chunks = chunkDocument({
      docType: 'spec',
      pages: [
        {
          pageNumber: 3,
          source: 'text',
          text: [
            '4.1 General Requirements',
            'Bituminous mixes shall conform to MoRTH Section 500.',
            '4.2.1 Aggregate Gradation',
            'Coarse aggregates shall consist of crushed stone.',
          ].join('\n'),
        },
      ],
    });

    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatchObject({
      page: 3,
      clauseNumber: '4.1',
      chunkType: 'text',
      source: 'text',
    });
    expect(chunks[0]?.sourceText).toContain('4.1 General Requirements');
    expect(chunks[1]).toMatchObject({
      page: 3,
      clauseNumber: '4.2.1',
      chunkType: 'text',
      source: 'text',
    });
    expect(chunks[1]?.sourceText).toContain('4.2.1 Aggregate Gradation');
  });

  it('detects tables with captions or aligned/delimited columns as ONE chunk with header at top and jsonb rows', () => {
    const chunks = chunkDocument({
      docType: 'quality_manual',
      pages: [
        {
          pageNumber: 7,
          source: 'text',
          text: [
            '5.3 Pavement Crust Composition',
            'The approved crust thickness values are listed below.',
            'Table 5.1: Design Crust Layers',
            'Layer  Thickness (mm)  Material',
            'BC  40  Bituminous Concrete',
            'DBM  90  Dense Bituminous Macadam',
            'WMM  250  Wet Mix Macadam',
            'All layers require compaction testing.',
          ].join('\n'),
        },
      ],
    });

    const tableChunks = chunks.filter((c) => c.chunkType === 'table');
    expect(tableChunks).toHaveLength(1);

    const table = tableChunks[0]!;
    expect(table.page).toBe(7);
    expect(table.clauseNumber).toBe('5.3');
    expect(table.content.startsWith('Layer  Thickness (mm)  Material\n')).toBe(true);
    expect(table.sourceText).toContain('Table 5.1: Design Crust Layers');
    expect(table.sourceText).not.toMatch(/^Layer\s+Thickness/);
    expect(table.tableRow).toEqual([
      { Layer: 'BC', 'Thickness (mm)': '40', Material: 'Bituminous Concrete' },
      { Layer: 'DBM', 'Thickness (mm)': '90', Material: 'Dense Bituminous Macadam' },
      { Layer: 'WMM', 'Thickness (mm)': '250', Material: 'Wet Mix Macadam' },
    ]);

    const pipeChunks = chunkDocument({
      docType: 'spec',
      pages: [
        {
          pageNumber: 2,
          source: 'text',
          text: [
            '| Test | Frequency |',
            '| --- | --- |',
            '| Density | Daily |',
            '| Bitumen Content | Per 100 MT |',
          ].join('\n'),
        },
      ],
    });
    expect(pipeChunks).toHaveLength(1);
    expect(pipeChunks[0]?.chunkType).toBe('table');
    expect(pipeChunks[0]?.tableRow).toEqual([
      { Test: 'Density', Frequency: 'Daily' },
      { Test: 'Bitumen Content', Frequency: 'Per 100 MT' },
    ]);
  });

  it('splits long plain text into 300-500 token chunks with 40-token overlap and never crosses pages', () => {
    const makeSentences = (prefix: string, count: number): string =>
      Array.from({ length: count }, (_, i) => `${prefix}${i} pavement compaction density test.`).join(' ');

    // 180 sentences * 5 tokens = 900 tokens on page 1
    const page1Text = `6.1 Earthwork\n${makeSentences('p1w', 180)}`;
    const page2Text = '6.2 Subgrade\nShort page two clause.';

    const chunks = chunkDocument({
      docType: 'spec',
      pages: [
        { pageNumber: 1, source: 'text', text: page1Text },
        { pageNumber: 2, source: 'text', text: page2Text },
      ],
    });

    const p1Chunks = chunks.filter((c) => c.page === 1);
    const p2Chunks = chunks.filter((c) => c.page === 2);

    expect(p1Chunks.length).toBeGreaterThanOrEqual(2);
    expect(p2Chunks).toHaveLength(1);
    expect(p2Chunks[0]?.content).toBe(page2Text);

    for (let i = 0; i < p1Chunks.length; i += 1) {
      const tokenCount = countChunkTokens(p1Chunks[i]!.content);
      expect(tokenCount).toBeLessThanOrEqual(500);
      if (i < p1Chunks.length - 1) {
        expect(tokenCount).toBeGreaterThanOrEqual(300);

        const prevTokens = p1Chunks[i]!.sourceText.trim().split(/\s+/);
        const nextTokens = p1Chunks[i + 1]!.sourceText.trim().split(/\s+/);
        expect(nextTokens.slice(0, 40)).toEqual(prevTokens.slice(-40));
      }
      // sourceText must be an exact substring of page 1 text
      expect(page1Text).toContain(p1Chunks[i]!.sourceText);
    }
  });

  it('prefixes circular chunks with "Circular amending <clause>:" while keeping sourceText exact', () => {
    const rawClauseText = '2.4 Revised Defect Liability Period\nThe DLP is extended to 60 months.';
    const chunks = chunkDocument({
      docType: 'circular',
      amendsClause: 'Clause 2.4',
      pages: [
        {
          pageNumber: 1,
          source: 'ocr',
          text: rawClauseText,
        },
      ],
    });

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toBe(`Circular amending Clause 2.4: ${rawClauseText}`);
    expect(chunks[0]?.sourceText).toBe(rawClauseText);
    expect(chunks[0]?.source).toBe('ocr');
    expect(chunks[0]?.clauseNumber).toBe('2.4');
  });

  it('keeps large tables (>500 tokens) in one chunk with repeated header and preserves page numbers across pages', () => {
    const tableRows = Array.from(
      { length: 65 },
      (_, idx) => `Layer-${idx + 1}  ${idx + 10} mm  97% Marshall Compaction Standard Spec`,
    );

    const chunks = chunkDocument({
      docType: 'quality_manual',
      pages: [
        {
          pageNumber: 4,
          source: 'text',
          text: [
            '5.4 Comprehensive Layer Matrix',
            'Table 5.4: Full Corridor Testing Matrix',
            'Layer  Thickness  Requirement',
            ...tableRows,
          ].join('\n'),
        },
        {
          pageNumber: 5,
          source: 'text',
          text: [
            '5.5 Field Calibration Rules',
            'All gauges shall be calibrated daily.',
          ].join('\n'),
        },
      ],
    });

    const page4Tables = chunks.filter((c) => c.page === 4 && c.chunkType === 'table');
    expect(page4Tables).toHaveLength(1);
    const largeTable = page4Tables[0]!;
    expect(countChunkTokens(largeTable.content)).toBeGreaterThan(500);
    expect(largeTable.tableRow).toHaveLength(65);
    // Caption table repeats header row at the top of content
    expect(largeTable.content.startsWith('Layer  Thickness  Requirement\nTable 5.4:')).toBe(true);
    expect(largeTable.content.split('Layer  Thickness  Requirement').length - 1).toBe(2);

    const page5Chunks = chunks.filter((c) => c.page === 5);
    expect(page5Chunks).toHaveLength(1);
    expect(page5Chunks[0]?.clauseNumber).toBe('5.5');
    expect(page5Chunks[0]?.sourceText).not.toContain('Layer-65');
    expect(chunks.every((c) => c.page === 4 || c.page === 5)).toBe(true);
  });
});
