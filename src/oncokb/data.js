const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');

const SPECS = require('./specs.json');
const { parseFusion } = require('./variants');
const { logger } = require('../logging');

// FIXES. SOME ADDRESSED IN KBDEV-1603.
const CATALOGUE_VARIANT = new Set([ // discarding all that is listed here
    'ar-v567es',
    'egfr-vii',
    'egfr-viii',
    'egfr-viv',
    // 'egfr-vv', // keeping since the corresponding proteinChange is given
    'dnmt3b-dnmt3b7',
]);
const DISCARDED_PROTEIN_CHANGE = new Map([
    ['1_2772trunc', 'Positions seems incorrects; will fallback to the variant description instead'],
]);
const DISCARDED_VARIANT = new Map([]);

// FIXES. SOME ADDRESSED IN KBDEV-1603
const HARDCODED_DISEASE = new Map([
    // There is a special 'all solid tumors (excluding colorectal cancer)' disease node
    // already in GraphKB (KBDEV-1613), so no need to hardcode that one.
    [
        'all solid tumors (excluding bladder cancer)',
        'all solid tumors',
    ],
    [
        'all solid tumors (excluding cholangiocarcinoma, bladder cancer)',
        'all solid tumors',
    ],
    [
        'diffuse glioma (excluding diffuse astrocytoma, myb- or mybl1-altered, astrocytoma, idh-mutant, glioma, nos, oligodendroglioma, idh-mutant, and 1p/19q-codeleted, diffuse midline glioma, h3 k27-altered)',
        'diffuse glioma',
    ],
    [
        'esophagogastric cancer',
        'esophagogastric adenocarcinoma',
    ],
    [
        'hepatobiliary cancer',
        'malignant hepatobiliary neoplasm',
    ],
    [
        'myeloproliferative neoplasms',
        'myeloproliferative neoplasm',
    ],
    [
        'non-small cell lung cancer (excluding lung squamous cell carcinoma)',
        'lung adenocarcinoma',
    ],
    [
        'oligodendroglioma, idh-mutant, and 1p/19q-codeleted',
        'oligodendroglioma, idh-mutant and 1p/19q-codeleted',
    ],
    [
        'ovarian/fallopian tube cancer',
        'malignant female reproductive system neoplasm',
    ],
    [
        'pediatric-type diffuse high-grade glioma (excluding diffuse hemispheric glioma, h3 g34-mutant, infant-type hemispheric glioma, diffuse pediatric-type high-grade glioma, h3-wildtype and idh-wildtype)',
        'pediatric-type diffuse high-grade glioma',
    ],
    [
        'primary dlbcl of the central nervous system',
        'primary diffuse large b-cell lymphoma of the central nervous system',
    ],
]);
// FUSION PARTNERS GENE'S ALIASES/DEPRECATED NAMES
const HARDCODED_GENE = new Map([
    ['CHOP', 'DDIT3'], // CHOP in v7.4. DDIT3 in v7.5
    ['MOZ', 'KAT6A'], // MOZ in v7.4. KAT6A in v7.5
    ['TEL', 'ETV6'], // TEL in v7.4. ETV6 in v7.5
    ['TIF2', 'NCOA2'], // TIF2 in v7.4. NCOA2 in v7.5
    ['FIG', 'GOPC'], // FIG in v7.4. GOPC in v7.5
    ['SIL', 'PMEL'], // SIL in v7.4. PMEL in v7.5
]);
const HARDCODED_GRCH38ISOFORM = new Map([
    ['ENST00000289153', 'ENST00000674063'],
]);
const HARDCODED_PROTEIN_CHANGE = new Map([
    // extra whitespace:
    ['HNRNPA2B1- NTRK3 Fusion', 'HNRNPA2B1-NTRK3 Fusion'],
    ['D569 _Y580del', 'D569_Y580del'],
    // insertion coord. as a range:
    ['A763insLQEA', 'A763_764insLQEA'],
    ['H773insLGNP', 'H773_774insLGNP'],
    ['L135insALELGN', 'L135_136insALELGN'],
    ['T15insVR', 'T15_16insVR'],
    ['T574insTQLPYD', 'T574_575insTQLPYD'],
    ['T599insTT', 'T599_T600insTT'],
    ['T76insTLDT', 'T76_77insTLDT'],
    // truncating frameshift:
    ['L1750Afs25', 'L1750Afs*25'],
    ['S318fsX300', 'S318fs*300'],
]);
const HARDCODED_VARIANT = new Map([
    ['HNRNPA2B1- NTRK3 Fusion', 'HNRNPA2B1-NTRK3 Fusion'], // extra whitespace
    ['exon 1-7 inversion', 'e.1_7inv'],
    ['c.651+30ins111', 'c.651+30_651+31ins111'], // range
]);

// REGEX
const EXCLUSIONS_REGEX = /^(.+?)\s+[{(](excluding[^})]+)[})]$/i;
const GENE_WITH_ALIAS_REGEX = /^(\S+)\s+\(/;

// RECODING from GRCh37 to GRCh38. Needs to be precomputed and listed here.
// Real-time recoding also availaible but slow and has its own caveats.
// Keys from `${r.grch37Isoform} ${r.grch38Isoform} ${r.proteinChange}`
const RECODED_PROTEIN_CHANGE = new Map([]);
// Keys from `${r.grch37Isoform} ${r.grch38Isoform} ${r.variant}`
const RECODED_VARIANT = new Map([]);


/**
 * Given  dirpath to the OncoKB input files,
 * validates content and returns the parsed data.
 *
 * @param {string} dirpath the directory path of the OncoKB input files
 * @param {boolean} actionableOnly if not uploading OncoKB annotated records
 * @param {object} [specs=SPECS] the OocoKB files specifications
 * @returns {object} data object; { actionable: [{}, ...], annotated: [{}, ...] }
 */
const parseAndValidateData = (dirpath, actionableOnly, specs = SPECS) => {
    logger.info('\nSPEC VALIDDATION:');
    const data = {};
    const ajv = new Ajv();

    for (const [type, input] of Object.entries(specs)) {
        if (actionableOnly && type === 'annotated') {
            data[type] = [];
            continue;
        }
        if (!fs.existsSync(path.join(dirpath, input.filename))) {
            throw new Error(`Expected input file (${input.filename}) does not exist in directory ${dirpath}`);
        }

        data[type] = JSON.parse(
            fs.readFileSync(
                path.join(dirpath, input.filename),
                { encoding: 'utf8' },
            ),
        );

        if (input.spec) {
            // validating the whole files at once instead of record by record
            if (!ajv.compile(input.spec)(data[type])) {
                throw new Error(`Input file ${input.filename} do not conforms to specifications`);
            } else {
                logger.info(`Input file ${input.filename}`);
            }
        }
    }

    return data;
};

/**
 * Given a dirpath to the OncoKB input files:
 * - validates and parses data
 * - fixes known malformed values (actionable & annotated records only)
 *
 * Adds 2 new properties to actionable & annotated records:
 * - _original: deep copied original data (before any fix)
 * - _comments: logging messages
 *
 * @param {string} dirpath the directory path of the OncoKB input files
 * @param {boolean} actionableOnly if not uploading OncoKB annotated records
 * @returns {object} data object; { actionable: [{}, ...], annotated: [{}, ...] }
 */
const getDataAndApplyFixes = (dirpath, actionableOnly) => {
    logger.info('\n\n** INPUT FILES **');
    logger.info(`Accessing files from ${dirpath}`);

    // SPECIFICATIONS
    const data = parseAndValidateData(dirpath, actionableOnly);

    // FIXES
    logger.info('\nDATA FIXES:');

    for (const type of ['actionable', 'annotated']) {
        for (const [i, r] of data[type].entries()) {
            // Preserving original data and tracking fixes
            r._original = JSON.parse(JSON.stringify(r));
            r._comments = '';

            // GENES
            // Negative entrezGeneId other than -2 (other biomarkers); e.g. -1029 (in v7.2)
            if (r.entrezGeneId < 0 && r.entrezGeneId !== -2) {
                const fix = Math.abs(r.entrezGeneId);
                const msg = `Fixed malformed negative entrezGeneId (${r.entrezGeneId} to ${fix}).`;
                r.entrezGeneId = fix;
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }
            // Gene with alias info in parenthesis; e.g. 'CDKN2A (p14)' (in v7.2)
            if (GENE_WITH_ALIAS_REGEX.exec(r.gene)) {
                const fix = r.gene.match(GENE_WITH_ALIAS_REGEX)[1];
                const msg = `Fixed malformed gene notation (${r.gene} to ${fix}).`;
                r.gene = fix;
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }

            // GENES IN FUSION BIOMARKERS
            const fusion = parseFusion(r, false);

            if (fusion) {
                if (fusion.reference2) {
                    const ref1 = HARDCODED_GENE.has(fusion.reference1)
                        ? HARDCODED_GENE.get(fusion.reference1)
                        : fusion.reference1;
                    const ref2 = HARDCODED_GENE.has(fusion.reference2)
                        ? HARDCODED_GENE.get(fusion.reference2)
                        : fusion.reference2;
                    const fix = `${ref1}-${ref2} Fusion`;

                    if (r.variant !== fix) {
                        if (r.variant === r.proteinChange) {
                            r.proteinChange = fix;
                        }
                        const msg = `Fixed deprecated gene notation in fusion variant (${r.variant} to ${fix}).`;
                        r.variant = fix;
                        r._comments += `${msg}\n`;
                        logger.warn(msg);
                    }
                }
            }

            // BIOMARKERS
            // Discarded Alu element
            if (/^c\..*alu$/i.test(r.variant)) {
                const msg = `Discarding variant (${r.variant}): Ambiguous Alu element not supported.`;
                r.variant = null;
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }
            // Hardcoded discarded cases
            if (DISCARDED_VARIANT.has(r.variant)) {
                const msg = `Discarding variant (${r.variant}): ${DISCARDED_VARIANT.get(r.variant)}.`;
                r.variant = null;
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }
            if (DISCARDED_PROTEIN_CHANGE.has(r.proteinChange)) {
                const msg = `Discarding proteinChange (${r.proteinChange}): ${DISCARDED_PROTEIN_CHANGE.get(r.proteinChange)}.`;
                r.proteinChange = null;
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }
            // Hardcoded proteinChange fixes
            if (HARDCODED_PROTEIN_CHANGE.has(r.proteinChange)) {
                const fix = HARDCODED_PROTEIN_CHANGE.get(r.proteinChange);
                const msg = `Fixed malformed proteinChange notation (${r.proteinChange} to ${fix}).`;
                r.proteinChange = fix;
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }

            // Known deprecated transcript
            if (HARDCODED_GRCH38ISOFORM.has(r.grch38Isoform)) {
                const fix = HARDCODED_GRCH38ISOFORM.get(r.grch38Isoform);
                const msg = `Updated grch38Isoform ${r.grch38Isoform} to ${fix}.`;
                r.grch38Isoform = fix;
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }

            // Hardcoded variant fixes
            if (HARDCODED_VARIANT.has(r.variant)) {
                const fix = HARDCODED_VARIANT.get(r.variant);
                const msg = `Fixed malformed variant notation (${r.variant} to ${fix}).`;
                r.variant = fix;
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }
            // One specific case involving both variant and proteinChange props (v7.2)
            if (r.proteinChange === 'c465C>T' && r.variant === 'Single Nucleotide Polymorphism') {
                const fix = 'c.465C>T';
                const msg = `Fixed malformed notation (${r.proteinChange} to ${fix}), from proteinChange to variant.`;
                r.proteinChange = null;
                r.variant = fix; // from proteinChange, with edit
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }
            // Not supporting catalogue variant yet
            if (CATALOGUE_VARIANT.has(`${r.gene}-${r.variant}`.toLowerCase())) {
                const msg = `Not supporting catalogue variant yet (${r.gene}-${r.variant}).`;
                r.variant = null;
                r.proteinChange = null;
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }

            // Not supporting exclusions on biomarkers
            for (const prop of ['variant', 'proteinChange']) {
                if (EXCLUSIONS_REGEX.exec(r[prop])) {
                    const msg = `Not supporting exclusions on ${prop}: '${r[prop]}'.`;
                    r[prop] = null;
                    r._comments += `${msg}\n`;
                    logger.warn(msg);
                }
            }

            // Pathogenic Variants as Germline Oncogenic Mutations. KBDEV-1561
            // (needs to come after the exclusions fixes)
            if (r.variant === 'Pathogenic Variants') {
                const fix = 'Oncogenic Mutations';
                const msg = `Changing variant notation ${r.variant} to ${fix}.`;
                r.variant = fix;
                r._comments += `${msg}\n`;
                logger.info(msg); // info!
            }

            // RECODING from GRCh37 to GRCh38
            // when needed, based on precomputed recoding
            const proteinChangeKey = `${r.grch37Isoform} ${r.grch38Isoform} ${r.proteinChange}`;
            const variantKey = `${r.grch37Isoform} ${r.grch38Isoform} ${r.variant}`;

            if (RECODED_PROTEIN_CHANGE.has(proteinChangeKey)) {
                const recoded = RECODED_PROTEIN_CHANGE.get(proteinChangeKey);
                const msg = `Recoding ${r.proteinChange} to ${recoded}.`;
                r.proteinChange = recoded;
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }
            if (RECODED_VARIANT.has(variantKey)) {
                const recoded = RECODED_VARIANT.get(variantKey);
                const msg = `Recoding ${r.variant} to ${recoded}.`;
                r.variant = recoded;
                r._comments += `${msg}\n`;
                logger.warn(msg);
            }

            // DISEASES
            if (type === 'actionable') {
                // Silent fixes
                r.cancerType = r.cancerType
                    .replace(/\s+/g, ' ') // removes extra whitespaces
                    .toLowerCase()
                    .trim();

                // Hardcoded disease fixes
                if (HARDCODED_DISEASE.has(r.cancerType)) {
                    const fix = HARDCODED_DISEASE.get(r.cancerType);
                    const msg = `Fixed disease notation from ${r.cancerType} to ${fix}.`;
                    r.cancerType = fix;
                    r._comments += `${msg}\n`;
                    logger.warn(msg);
                }
            }

            // PRESERVING CHANGES
            data[type][i] = r;
        }
    }

    return data;
};

module.exports = {
    CATALOGUE_VARIANT,
    DISCARDED_PROTEIN_CHANGE,
    DISCARDED_VARIANT,
    EXCLUSIONS_REGEX,
    GENE_WITH_ALIAS_REGEX,
    HARDCODED_DISEASE,
    HARDCODED_GENE,
    HARDCODED_PROTEIN_CHANGE,
    HARDCODED_VARIANT,
    RECODED_PROTEIN_CHANGE,
    RECODED_VARIANT,
    getDataAndApplyFixes,
    parseAndValidateData,
};
