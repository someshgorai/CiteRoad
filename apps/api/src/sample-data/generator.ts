import fs from 'node:fs/promises';
import path from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import type { DocumentType } from '../modules/chunker/index.js';
import { renderTextLinesToPng } from './bitmapPng.js';

export interface ManifestEntry {
  filename: string;
  title: string;
  doc_type: DocumentType;
  issue_date: string;
  effective_date: string;
  package_code: string;
  amends_file?: string;
  amends_clause?: string;
  page_count: number;
  has_scanned_page?: boolean;
  seed_role: 'corpus' | 'replace_demo';
  replaces_file?: string;
}

export interface SampleManifest {
  project: string;
  generated_at: string;
  total_corpus_documents: number;
  total_corpus_pages: number;
  total_scanned_pages: number;
  documents: ManifestEntry[];
}

interface PageLineRow {
  type?: 'text' | 'table_row';
  text?: string;
  cells?: readonly string[];
}

interface PageSpec {
  kind: 'text' | 'scanned_image';
  lines: string[];
  rows?: PageLineRow[];
}

interface DocumentBlueprint {
  meta: Omit<ManifestEntry, 'page_count'>;
  pages: PageSpec[];
}

function repeatFillerPages(
  sectionPrefix: string,
  startPage: number,
  count: number,
  topic: string,
): PageSpec[] {
  const pages: PageSpec[] = [];
  for (let i = 0; i < count; i += 1) {
    const idx = startPage + i;
    const clause = `${sectionPrefix}.${idx}`;
    pages.push({
      kind: 'text',
      lines: [
        `${clause} ${topic} — Technical Compliance Record (Page ${idx})`,
        `All construction works along the National Highway 48-Bypass Corridor shall comply with`,
        `IRC:SP:84-2019, MoRTH Fifth Revision Specifications, and the Independent Engineer's`,
        `approved Quality Assurance Plan. Field engineers shall record chainage, layer thickness,`,
        `ambient temperature, and laboratory test register reference numbers before signing off`,
        `Stage Passing Certificates for Section ${clause}.`,
        ``,
        `${clause}.1 Field Verification and Tolerance Checks`,
        `Survey benchmarks shall be checked every 250 m along the centerline. Any deviation`,
        `exceeding +/- 10 mm in finished level shall be rectified prior to laying the subsequent`,
        `pavement course. Non-conformance reports (NCR) must be closed within 7 working days.`,
      ],
    });
  }
  return pages;
}

function buildBlueprints(): DocumentBlueprint[] {
  const blueprints: DocumentBlueprint[] = [];

  // 1. Concession Agreement (Contract, all, 35 pages)
  blueprints.push({
    meta: {
      filename: '01_concession_agreement.pdf',
      title: 'Concession Agreement — NH-48 Bypass Corridor',
      doc_type: 'contract',
      issue_date: '2025-01-10',
      effective_date: '2025-01-15',
      package_code: 'all',
      seed_role: 'corpus',
    },
    pages: [
      {
        kind: 'text',
        lines: [
          'CONCESSION AGREEMENT — NH-48 SIX-LANING BYPASS CORRIDOR',
          '',
          '1.1 Scope of the Project',
          'The Concessionaire shall design, engineer, finance, construct, operate, and maintain',
          'the 130 km six-lane divided highway corridor across Packages PKG1, PKG2, and PKG3.',
          '',
          '9.5 Environmental and Forest Clearance Milestones',
          'Stage-I clearance compliance certificates shall be submitted to the Authority Engineer',
          'within 30 days of Appointed Date prior to commencing clearing and grubbing operations.',
        ],
      },
      {
        kind: 'text',
        lines: [
          '13.3 Defect Liability Period',
          'The Defect Liability Period (DLP) for all flexible and rigid pavement works, drainage',
          'structures, and roadside furniture shall be 24 months from the Provisional Completion',
          'Certificate date. The Concessionaire shall rectify any rutting, cracking, or settlement',
          'exceeding MoRTH tolerance limits within 28 days of notice at its sole cost.',
          '',
          '18.4 Retention Money and Interim Payment Terms',
          'Retention money equal to 5% of each Interim Payment Certificate (IPC) shall be deducted',
          'until the aggregate retention reaches 2.5% of Contract Price. Interim payments shall be',
          'certified by the Independent Engineer within 28 days of complete IPC submission.',
        ],
      },
      ...repeatFillerPages('19', 3, 33, 'Contractual Obligations and Dispute Resolution'),
    ],
  });

  // 2. Technical Specifications (spec, all, 40 pages)
  blueprints.push({
    meta: {
      filename: '02_technical_specifications.pdf',
      title: 'Technical Specifications — Road and Pavement Works',
      doc_type: 'spec',
      issue_date: '2025-01-12',
      effective_date: '2025-01-20',
      package_code: 'all',
      seed_role: 'corpus',
    },
    pages: [
      {
        kind: 'text',
        lines: [
          'TECHNICAL SPECIFICATIONS — PAVEMENT & EARTHWORK',
          '',
          '4.12.3 Bituminous Concrete Field Compaction Density',
          'After final rolling, the field compaction density of Bituminous Concrete (BC) and Dense',
          'Bituminous Macadam (DBM) courses shall achieve not less than 97% of the laboratory',
          'Marshall specimen density determined in accordance with ASTM D2726.',
          '',
          '6.4.2 Bituminous Concrete Wearing Course Thickness and Stability',
          'On main carriageway lanes, the minimum compacted Bituminous Concrete (BC) wearing',
          'course thickness shall be 40 mm using VG-30 viscosity grade bitumen, with minimum',
          'Marshall stability of 9.0 kN at 60 degrees Celsius.',
        ],
      },
      {
        kind: 'text',
        lines: [
          '6.9 Longitudinal Median Pipe Drain Backfill and Catchpits',
          'Minimum compacted filter backfill sand cover above longitudinal perforated median pipe',
          'drains shall be 300 mm, and inspection catchpit spacing shall not exceed 50 m.',
        ],
      },
      ...repeatFillerPages('6', 3, 38, 'Granular and Bituminous Pavement Specifications'),
    ],
  });

  // 3. Quality Assurance Manual (quality_manual, all, 20 pages, with explicit table)
  blueprints.push({
    meta: {
      filename: '03_quality_assurance_manual.pdf',
      title: 'Quality Assurance & Testing Manual',
      doc_type: 'quality_manual',
      issue_date: '2025-01-15',
      effective_date: '2025-01-20',
      package_code: 'all',
      seed_role: 'corpus',
    },
    pages: [
      {
        kind: 'text',
        lines: [],
        rows: [
          { text: 'QUALITY ASSURANCE MANUAL — LABORATORY AND FIELD TESTING' },
          { text: '' },
          { text: '5.2.1 Mandatory Quality Control Testing Schedule' },
          { text: 'All pavement layers shall undergo routine density and gradation verification at the' },
          { text: 'frequencies specified below prior to approval of the next layer.' },
          { text: '' },
          { text: 'Table 5.1: Test frequency per layer' },
          {
            type: 'table_row',
            cells: ['Layer', 'Primary Test', 'Test Frequency', 'Acceptance Criterion'],
          },
          {
            type: 'table_row',
            cells: ['Embankment', 'Field Dry Density', '1 per 3000 sqm', '95% MDD'],
          },
          {
            type: 'table_row',
            cells: ['Subgrade', 'Field Dry Density & CBR', '1 per 1500 sqm', '97% MDD'],
          },
          {
            type: 'table_row',
            cells: ['GSB', 'Gradation & Field Density', '1 per 1000 sqm', '98% MDD'],
          },
          {
            type: 'table_row',
            cells: ['WMM', 'Field Density & Moisture', '1 per 1000 sqm', '98% MDD'],
          },
          {
            type: 'table_row',
            cells: ['DBM', 'Core Density & Bitumen Content', '1 per 700 sqm', '97% Marshall'],
          },
          {
            type: 'table_row',
            cells: ['BC', 'Core Density & Marshall Stability', '1 per 500 sqm', '97% Marshall'],
          },
        ],
      },
      ...repeatFillerPages('5', 2, 19, 'Material Testing and Calibration Procedures'),
    ],
  });

  // 4-6. DPRs for PKG1, PKG2, PKG3 (20 pages each)
  blueprints.push({
    meta: {
      filename: '04_dpr_package_1.pdf',
      title: 'Detailed Project Report — Package 1 (Km 0+000 to Km 42+500)',
      doc_type: 'other',
      issue_date: '2025-01-18',
      effective_date: '2025-01-25',
      package_code: 'PKG1',
      seed_role: 'corpus',
    },
    pages: [
      {
        kind: 'text',
        lines: [
          'DETAILED PROJECT REPORT — PACKAGE 1 (PKG1)',
          '',
          '2.1.1 Alignment and Cross-Section Summary',
          'Package 1 covers Km 0+000 to Km 42+500 through flat agricultural terrain with',
          '14 box culverts, 3 minor bridges, and 1 trumpet interchange.',
        ],
      },
      ...repeatFillerPages('2', 2, 19, 'Package 1 Geometric and Pavement Design'),
    ],
  });

  blueprints.push({
    meta: {
      filename: '05_dpr_package_2.pdf',
      title: 'Detailed Project Report — Package 2 (Km 42+500 to Km 88+000)',
      doc_type: 'other',
      issue_date: '2025-01-18',
      effective_date: '2025-01-25',
      package_code: 'PKG2',
      seed_role: 'corpus',
    },
    pages: [
      {
        kind: 'text',
        lines: [
          'DETAILED PROJECT REPORT — PACKAGE 2 (PKG2)',
          '',
          '3.1.1 Major River Crossing and Viaduct',
          'Package 2 spans Km 42+500 to Km 88+000 and includes a 1.8 km elevated viaduct',
          'supported on 1200 mm diameter bored cast-in-situ RCC piles.',
        ],
      },
      ...repeatFillerPages('3', 2, 19, 'Package 2 Viaduct and Embankment Design'),
    ],
  });

  blueprints.push({
    meta: {
      filename: '06_dpr_package_3.pdf',
      title: 'Detailed Project Report — Package 3 (Km 88+000 to Km 130+000)',
      doc_type: 'other',
      issue_date: '2025-01-18',
      effective_date: '2025-01-25',
      package_code: 'PKG3',
      seed_role: 'corpus',
    },
    pages: [
      {
        kind: 'text',
        lines: [
          'DETAILED PROJECT REPORT — PACKAGE 3 (PKG3)',
          '',
          '4.1.1 Twin-Tube Tunnel and Toll Plaza',
          'Package 3 runs from Km 88+000 to Km 130+000 across hilly terrain with a 950 m',
          'twin-tube NATM tunnel and an 18-lane hybrid electronic toll plaza.',
        ],
      },
      ...repeatFillerPages('4', 2, 19, 'Package 3 Tunnel and Slope Protection Design'),
    ],
  });

  // 7-10. Additional baseline specs & manuals (4 docs, 10 pages each)
  const extraBaseline: Array<{
    filename: string;
    title: string;
    doc_type: DocumentType;
    package_code: string;
    prefix: string;
    summary: string;
    page2Lines?: string[];
  }> = [
    {
      filename: '07_highway_drainage_manual.pdf',
      title: 'Highway Stormwater Drainage Design Manual',
      doc_type: 'spec',
      package_code: 'all',
      prefix: '7',
      summary: '7.1.1 Lined trapezoidal median and roadside drains designed for 50-year storm return.',
      page2Lines: [
        '7.1.2 Longitudinal Median Pipe Drain Backfill and Catchpits',
        'Minimum compacted coarse-aggregate backfill cover above longitudinal perforated median pipe',
        'drains shall be 450 mm (sand backfill is prohibited), and inspection catchpit spacing',
        'shall not exceed 30 m along median drains.',
      ],
    },
    {
      filename: '08_bridge_structures_spec.pdf',
      title: 'Bridge and Viaduct Structural Concrete Specification (PKG2)',
      doc_type: 'spec',
      package_code: 'PKG2',
      prefix: '8',
      summary: '8.1.2 Prestressed concrete box-girder spans shall use M45 grade concrete with silica fume.',
    },
    {
      filename: '09_safety_audit_guidelines.pdf',
      title: 'Work Zone Traffic Safety Audit Manual',
      doc_type: 'quality_manual',
      package_code: 'all',
      prefix: '9',
      summary: '9.1.1 Retro-reflective W-beam crash barriers and solar studs at 18 m spacing.',
    },
    {
      filename: '10_environmental_management_plan.pdf',
      title: 'Environmental Management and Dust Mitigation Plan',
      doc_type: 'other',
      package_code: 'all',
      prefix: '10',
      summary: '10.1.1 Twice-daily water sprinkling at haul roads and acoustic barriers near schools.',
    },
  ];

  for (const item of extraBaseline) {
    const pages: PageSpec[] = [
      {
        kind: 'text',
        lines: [item.title.toUpperCase(), '', item.summary],
      },
    ];
    if (item.page2Lines) {
      pages.push({ kind: 'text', lines: item.page2Lines });
      pages.push(...repeatFillerPages(item.prefix, 3, 8, item.title));
    } else {
      pages.push(...repeatFillerPages(item.prefix, 2, 9, item.title));
    }

    blueprints.push({
      meta: {
        filename: item.filename,
        title: item.title,
        doc_type: item.doc_type,
        issue_date: '2025-02-01',
        effective_date: '2025-02-05',
        package_code: item.package_code,
        seed_role: 'corpus',
      },
      pages,
    });
  }

  // 11-16. 6 Circulars (including #16 as scanned image-only page!)
  blueprints.push(
    {
      meta: {
        filename: '11_circular_01_retention_payment.pdf',
        title: 'Circular 2025-01: Revised Retention Money & IPC Payment Terms',
        doc_type: 'circular',
        issue_date: '2025-03-20',
        effective_date: '2025-04-01',
        package_code: 'all',
        amends_file: '01_concession_agreement.pdf',
        amends_clause: '18.4',
        seed_role: 'corpus',
      },
      pages: [
        {
          kind: 'text',
          lines: [
            'OFFICE CIRCULAR NO. 2025-01 — AMENDMENT TO CLAUSE 18.4',
            '',
            '18.4 Revised Retention Money and Interim Payment Terms',
            'In partial modification of Concession Agreement Clause 18.4, retention money',
            'deducted from each Interim Payment Certificate (IPC) is increased from 5% to 10%',
            'effective 2025-04-01. Furthermore, the Independent Engineer certification period',
            'for interim payments is reduced from 28 days to 14 days.',
          ],
        },
        ...repeatFillerPages('18', 2, 1, 'Circular 2025-01 Annexures'),
      ],
    },
    {
      meta: {
        filename: '12_circular_02_dlp_extension.pdf',
        title: 'Circular 2025-02: Extended Defect Liability Period',
        doc_type: 'circular',
        issue_date: '2025-05-01',
        effective_date: '2025-05-15',
        package_code: 'all',
        amends_file: '01_concession_agreement.pdf',
        amends_clause: '13.3',
        seed_role: 'corpus',
      },
      pages: [
        {
          kind: 'text',
          lines: [
            'OFFICE CIRCULAR NO. 2025-02 — AMENDMENT TO CLAUSE 13.3',
            '',
            '13.3 Extended Defect Liability Period',
            'Effective 2025-05-15, the Defect Liability Period (DLP) under Clause 13.3 of the',
            'Concession Agreement is extended from 24 months to 60 months from the Provisional',
            'Completion Certificate date. Defect rectification notice turnaround remains 15 days.',
          ],
        },
        ...repeatFillerPages('13', 2, 1, 'Circular 2025-02 Warranty Schedule'),
      ],
    },
    {
      meta: {
        filename: '13_circular_03_dbm_compaction.pdf',
        title: 'Circular 2025-03: Upgraded Bituminous Compaction Density',
        doc_type: 'circular',
        issue_date: '2025-05-25',
        effective_date: '2025-06-01',
        package_code: 'all',
        amends_file: '02_technical_specifications.pdf',
        amends_clause: '4.12.3',
        seed_role: 'corpus',
      },
      pages: [
        {
          kind: 'text',
          lines: [
            'TECHNICAL CIRCULAR NO. 2025-03 — AMENDMENT TO CLAUSE 4.12.3',
            '',
            '4.12.3 Revised Field Compaction Density',
            'Effective 2025-06-01, Clause 4.12.3 is amended to raise the minimum field compaction',
            'density of Bituminous Concrete (BC) and Dense Bituminous Macadam (DBM) courses',
            'from 97% to 98% of the laboratory Marshall specimen density.',
          ],
        },
        ...repeatFillerPages('4', 2, 1, 'Circular 2025-03 Core Verification Notes'),
      ],
    },
    {
      meta: {
        filename: '14_circular_04_wmm_test_frequency.pdf',
        title: 'Circular 2025-04: Increased WMM Field Density Test Frequency',
        doc_type: 'circular',
        issue_date: '2025-06-20',
        effective_date: '2025-07-01',
        package_code: 'all',
        amends_file: '03_quality_assurance_manual.pdf',
        amends_clause: '5.2.1',
        seed_role: 'corpus',
      },
      pages: [
        {
          kind: 'text',
          lines: [
            'QUALITY CIRCULAR NO. 2025-04 — AMENDMENT TO CLAUSE 5.2.1',
            '',
            '5.2.1 Revised WMM Test Frequency',
            'Effective 2025-07-01, in Table 5.1 of the Quality Assurance Manual, the Wet Mix',
            'Macadam (WMM) field density test frequency is tightened from 1 per 1000 sqm to',
            '1 per 500 sqm per compacted layer.',
          ],
        },
        ...repeatFillerPages('5', 2, 1, 'Circular 2025-04 QA Checklist'),
      ],
    },
    {
      meta: {
        filename: '15_circular_05_pkg1_bitumen_grade.pdf',
        title: 'Circular 2025-05: Package 1 Heavy-Axle Bitumen Grade Mandate',
        doc_type: 'circular',
        issue_date: '2025-08-01',
        effective_date: '2025-08-10',
        package_code: 'PKG1',
        amends_file: '02_technical_specifications.pdf',
        amends_clause: '6.4.2',
        seed_role: 'corpus',
      },
      pages: [
        {
          kind: 'text',
          lines: [
            'PACKAGE 1 CIRCULAR NO. 2025-05 — AMENDMENT TO CLAUSE 6.4.2',
            '',
            '6.4.2 Mandatory VG-40 Binder for Package 1',
            'Effective 2025-08-10, for Package 1 (PKG1) main carriageway lanes, Clause 6.4.2 is',
            'amended to mandate VG-40 viscosity grade bitumen in place of VG-30 due to heavy',
            'commercial axle loads observed in the updated traffic survey.',
          ],
        },
        ...repeatFillerPages('6', 2, 1, 'Circular 2025-05 Binder Compliance'),
      ],
    },
    {
      meta: {
        filename: '16_circular_06_scanned_clearance.pdf',
        title: 'Circular 2025-06: Forest Clearance Fast-Track Directive (Scanned)',
        doc_type: 'circular',
        issue_date: '2025-08-25',
        effective_date: '2025-09-01',
        package_code: 'all',
        amends_file: '01_concession_agreement.pdf',
        amends_clause: '9.5',
        has_scanned_page: true,
        seed_role: 'corpus',
      },
      pages: [
        {
          kind: 'scanned_image',
          lines: [
            'OFFICE CIRCULAR 2025-06',
            'AMENDMENT TO CLAUSE 9.5',
            '',
            '9.5 Forest Clearance Deadline',
            'Effective 2025-09-01, Stage-I',
            'clearance certificates shall be',
            'submitted within 15 days instead',
            'of 30 days of Appointed Date.',
          ],
        },
      ],
    },
  );

  // 17-24. 8 Minutes of Meetings (4 tagged to PKG2 / PKG3 only)
  const meetingConfigs: Array<{
    filename: string;
    title: string;
    package_code: string;
    issue_date: string;
    prefix: string;
    highlights: string[];
  }> = [
    {
      filename: '17_mom_kickoff_all.pdf',
      title: 'Minutes of Kick-Off Review Meeting (All Packages)',
      package_code: 'all',
      issue_date: '2025-01-22',
      prefix: '1',
      highlights: [
        '1.1.1 Mobilization of batching plants and NABL-accredited site laboratories approved.',
      ],
    },
    {
      filename: '18_mom_progress_q1_all.pdf',
      title: 'Minutes of Q1 Progress Review Meeting (All Packages)',
      package_code: 'all',
      issue_date: '2025-03-30',
      prefix: '2',
      highlights: [
        '2.1.1 Earthwork and GSB progress reviewed across all three corridor packages.',
      ],
    },
    {
      filename: '19_mom_safety_review_all.pdf',
      title: 'Minutes of Monsoon Safety Preparedness Meeting',
      package_code: 'all',
      issue_date: '2025-05-20',
      prefix: '3',
      highlights: [
        '3.1.1 Cross-drainage desilting and temporary diversion barricading verified.',
      ],
    },
    {
      filename: '20_mom_pkg1_alignment.pdf',
      title: 'Minutes of Package 1 Trumpet Interchange Alignment Meeting',
      package_code: 'PKG1',
      issue_date: '2025-04-12',
      prefix: '4',
      highlights: [
        '4.1.1 Package 1 ramp radius increased to 65 m at Km 18+400.',
      ],
    },
    {
      filename: '21_mom_pkg2_viaduct_pier.pdf',
      title: 'Minutes of Package 2 Viaduct Pier Foundation Meeting',
      package_code: 'PKG2',
      issue_date: '2025-04-28',
      prefix: '5',
      highlights: [
        '5.1.1 Package 2 viaduct pile caps P14 to P22 shall use M45 sulfate-resistant concrete',
        'with 20 m socketed pile depth into hard granite stratum.',
      ],
    },
    {
      filename: '22_mom_pkg2_girder_launch.pdf',
      title: 'Minutes of Package 2 Precast Girder Launching Meeting',
      package_code: 'PKG2',
      issue_date: '2025-06-14',
      prefix: '6',
      highlights: [
        '6.1.1 Package 2 launching gantry load-test protocol approved at 125% rated capacity.',
      ],
    },
    {
      filename: '23_mom_pkg3_tunnel_ventilation.pdf',
      title: 'Minutes of Package 3 Tunnel Jet-Fan Ventilation Meeting',
      package_code: 'PKG3',
      issue_date: '2025-07-08',
      prefix: '7',
      highlights: [
        '7.1.1 Package 3 twin-tube tunnel requires 16 reversible axial jet fans rated at 95 kW each',
        'with SCADA CO/visibility sensors spaced every 150 m.',
      ],
    },
    {
      filename: '24_mom_pkg3_toll_plaza.pdf',
      title: 'Minutes of Package 3 Hybrid Toll Plaza Design Meeting',
      package_code: 'PKG3',
      issue_date: '2025-07-24',
      prefix: '8',
      highlights: [
        '8.1.1 Package 3 toll plaza canopy expanded to 18 lanes including 2 dedicated oversize lanes.',
      ],
    },
  ];

  for (const mom of meetingConfigs) {
    blueprints.push({
      meta: {
        filename: mom.filename,
        title: mom.title,
        doc_type: 'minutes',
        issue_date: mom.issue_date,
        effective_date: mom.issue_date,
        package_code: mom.package_code,
        seed_role: 'corpus',
      },
      pages: [
        {
          kind: 'text',
          lines: [mom.title.toUpperCase(), '', ...mom.highlights],
        },
        ...repeatFillerPages(mom.prefix, 2, 3, mom.title),
      ],
    });
  }

  // 25. Second Scanned Image-Only Page PDF (PKG1 Site Inspection Memo)
  blueprints.push({
    meta: {
      filename: '25_scanned_site_inspection_memo.pdf',
      title: 'Scanned Site Inspection Memo — Package 1 Culvert Cover',
      doc_type: 'other',
      issue_date: '2025-07-15',
      effective_date: '2025-07-15',
      package_code: 'PKG1',
      has_scanned_page: true,
      seed_role: 'corpus',
    },
    pages: [
      {
        kind: 'scanned_image',
        lines: [
          'SITE INSPECTION MEMO PKG1',
          '',
          '11.4 Box Culvert Concrete Cover',
          'Minimum clear concrete cover for',
          'box culvert reinforcement shall',
          'be 75 mm on earth-facing faces.',
          'Inspector: Chief Resident Eng.',
        ],
      },
    ],
  });

  // 26. Extra Spec v2 PDF for Replace Demo (NOT uploaded during initial seed)
  blueprints.push({
    meta: {
      filename: '26_technical_specifications_v2.pdf',
      title: 'Technical Specifications — Road and Pavement Works (Revision 2)',
      doc_type: 'spec',
      issue_date: '2026-01-15',
      effective_date: '2026-02-01',
      package_code: 'all',
      seed_role: 'replace_demo',
      replaces_file: '02_technical_specifications.pdf',
    },
    pages: [
      {
        kind: 'text',
        lines: [
          'TECHNICAL SPECIFICATIONS — REVISION 2 (SUPERSEDES VERSION 1)',
          '',
          '4.12.3 Bituminous Concrete Field Compaction Density',
          'After final rolling, the field compaction density of Bituminous Concrete (BC) and Dense',
          'Bituminous Macadam (DBM) courses shall achieve not less than 97% of the laboratory',
          'Marshall specimen density determined in accordance with ASTM D2726.',
          '',
          '6.4.2 Bituminous Concrete Wearing Course Thickness and Stability (UPDATED IN V2)',
          'On main carriageway lanes, the minimum compacted Bituminous Concrete (BC) wearing',
          'course thickness is increased from 40 mm to 50 mm using polymer-modified bitumen (PMB-40),',
          'with minimum Marshall stability raised from 9.0 kN to 12.0 kN at 60 degrees Celsius.',
        ],
      },
      ...repeatFillerPages('6', 2, 9, 'Revision 2 Updated Pavement Specifications'),
    ],
  });

  return blueprints;
}

async function renderBlueprintPdf(blueprint: DocumentBlueprint): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(blueprint.meta.title);
  pdfDoc.setAuthor('CiteRoad Sample Generator');

  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  for (const pageSpec of blueprint.pages) {
    // A4 portrait points: 595 x 842
    const page = pdfDoc.addPage([595, 842]);

    if (pageSpec.kind === 'scanned_image') {
      const pngBytes = renderTextLinesToPng(pageSpec.lines);
      const pngImage = await pdfDoc.embedPng(pngBytes);
      page.drawImage(pngImage, {
        x: 0,
        y: 0,
        width: 595,
        height: 842,
      });
      continue;
    }

    const rowsToDraw: PageLineRow[] =
      pageSpec.rows ?? pageSpec.lines.map((line) => ({ type: 'text', text: line }));
    const columnX = [48, 130, 315, 435];

    let y = 780;
    rowsToDraw.forEach((row, idx) => {
      if (y < 48) {
        return;
      }

      if (row.type === 'table_row' && row.cells) {
        const isHeaderRow = row.cells[0] === 'Layer';
        row.cells.forEach((cell, colIdx) => {
          page.drawText(cell, {
            x: columnX[colIdx] ?? 48 + colIdx * 120,
            y,
            size: 9.5,
            font: isHeaderRow ? boldFont : font,
            color: rgb(0.08, 0.1, 0.14),
          });
        });
        y -= 18;
        return;
      }

      const line = row.text ?? '';
      if (line.trim().length === 0) {
        y -= 14;
        return;
      }
      const isHeading = idx === 0 || /^\d+(?:\.\d+)+/.test(line) || line.startsWith('Table ');
      page.drawText(line, {
        x: 48,
        y,
        size: idx === 0 ? 12 : 10,
        font: isHeading ? boldFont : font,
        color: rgb(0.08, 0.1, 0.14),
      });
      y -= idx === 0 ? 22 : 16;
    });
  }

  return pdfDoc.save();
}

/**
 * Generates all fictional road-project sample PDFs and `manifest.json` in `outDir`.
 */
export async function generateSampleData(outDir: string): Promise<SampleManifest> {
  await fs.mkdir(outDir, { recursive: true });
  const blueprints = buildBlueprints();
  const entries: ManifestEntry[] = [];

  for (const blueprint of blueprints) {
    const pdfBytes = await renderBlueprintPdf(blueprint);
    const outPath = path.join(outDir, blueprint.meta.filename);
    await fs.writeFile(outPath, pdfBytes);

    entries.push({
      ...blueprint.meta,
      page_count: blueprint.pages.length,
    });
  }

  const corpusDocs = entries.filter((d) => d.seed_role === 'corpus');
  const totalCorpusPages = corpusDocs.reduce((sum, d) => sum + d.page_count, 0);
  const totalScannedPages = blueprints
    .filter((b) => b.meta.seed_role === 'corpus')
    .reduce(
      (sum, b) => sum + b.pages.filter((p) => p.kind === 'scanned_image').length,
      0,
    );

  const manifest: SampleManifest = {
    project: 'NH-48 Six-Laning Bypass Corridor (CiteRoad Sample Corpus)',
    generated_at: new Date().toISOString(),
    total_corpus_documents: corpusDocs.length,
    total_corpus_pages: totalCorpusPages,
    total_scanned_pages: totalScannedPages,
    documents: entries,
  };

  await fs.writeFile(
    path.join(outDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
    'utf8',
  );

  return manifest;
}
