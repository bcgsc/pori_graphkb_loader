/* eslint-disable multiline-ternary */
const { convertRecordToQueryFilters, orderPreferredOntologyTerms, rid } = require('../graphkb');
const { logger } = require('../logging');
const sources = require('../sources');

/** @typedef {import('../graphkb').ApiConnection} ApiConnection */


const LIQUID_TISSUES = [
    'blood', // deprecated term, but maintained in GraphKB
    'lymph',
    'myeloid',
];

// grouping term exclusions (for OncoKB; KBDEV-1603)
const EXCLUSIONS = {
    liquid: [],
    solid: [
        ['all solid tumors (excluding colorectal cancer)', ['bowel', 'coadread']],
    ],
};


/**
 * Fetch/upload the GraphKB cancer term Disease record
 * Links to the NCIt cancer term as xRef
 *
 * @param {ApiConnection} conn the api connection object
 * @param {object} opt
 * @param {object} opt.source the GraphKB source record
 * @returns {Promise<object>} the cancer term record
 */
const cancerTerm = async (conn, { source }) => {
    let cancer,
        cancerNcit;

    // cancer term
    const content = {
        name: 'cancer',
        source: rid(source),
        sourceId: 'cancer',
    };

    try {
        // First try to update former cancer_oncokb term
        cancer = await conn.addRecord({
            content,
            fetchConditions: convertRecordToQueryFilters({ sourceId: 'cancer_oncokb' }),
            target: 'Disease',
            upsert: true,
        });
        logger.info('Fetched/uploaded/updated cancer term');
    } catch (err) {
        // Otherwise fetch/upload. Needs to be done in a seperate query
        // since we were updating the fetching condition in the previous query
        cancer = await conn.addRecord({
            content,
            existsOk: true,
            target: 'Disease',
        });
        logger.info('Fetched/uploaded cancer term');
    }

    // NCIt cancer term
    try {
        cancerNcit = await conn.getUniqueRecordBy({
            filters: {
                AND: [
                    { source: { filters: { name: 'ncit' }, target: 'Source' } },
                    { name: 'cancer' },
                ],
            },
            sort: orderPreferredOntologyTerms,
            target: 'Disease',
        });
    } catch (err) {
        logger.warn('cannot find \'cancer\' term from NCIt. Make sure the NCIt loader has been run!');
    }

    // 3. CrossReferenceOf NCIt cancer
    if (cancer && cancerNcit) {
        await conn.addRecord({
            content: {
                in: rid(cancerNcit),
                out: rid(cancer),
                source: rid(source),
            },
            existsOk: true,
            fetchExisting: false,
            target: 'CrossReferenceOf',
        });
        logger.info('Linked cancer term to NCIt cancer term');
    }

    return cancer;
};

/**
 * Fetch/upload a grouping term
 * Links to the GraphKB cancer term as SubClassOf
 *
 * @param {ApiConnection} conn the api connection object
 * @param {object} opt
 * @param {object} opt.cancer the cancer record
 * @param {object} opt.source the GraphKB source record
 * @param {string} opt.term the grouping term
 * @returns {Promise<object>} the grouping term record
 */
const groupingTerm = async (conn, { cancer, source, term }) => {
    let record;
    const body = { name: term, sourceId: term };

    try {
        // First try term from any source; will update former term (e.g. OncoKB) to GraphKB
        record = await conn.addRecord({
            content: {
                ...body,
                source: rid(source),
            },
            fetchConditions: convertRecordToQueryFilters(body),
            target: 'Disease',
            upsert: true,
        });
        logger.info(`Fetched/uploaded/updated grouping term '${term}'`);
    } catch (err) {
        // If more than one term, then fetch/upload term sourced from GraphKB
        record = await conn.addRecord({
            content: {
                ...body,
                source: rid(source),
            },
            existsOk: true,
            target: 'Disease',
        });
        logger.info(`Fetched/uploaded grouping term '${term}'`);
    }

    // SubClassOf cancer
    if (record && cancer) {
        await conn.addRecord({
            content: {
                in: rid(cancer),
                out: rid(record),
                source: rid(source),
            },
            existsOk: true,
            fetchExisting: false,
            target: 'SubClassOf',
        });
        logger.info('Linked grouping term to cancer (graphKB)');
    }

    return record;
};

/**
 * Links grouping terms to NCIt equivalent
 *
 * @param {ApiConnection} conn the api connection object
 * @param {object} opt
 * @param {object} opt.allLiquid the all liquid tumors term record
 * @param {object} opt.allSolid the all solid tumors term record
 * @param {object} opt.source the GraphKB source record
 */
const linkToNcitGroupingTerms = async (conn, { allLiquid, allSolid, source }) => {
    const links = [
        { groupingTerm: allLiquid, xRefSourceId: 'c116915' },
        { groupingTerm: allSolid, xRefSourceId: 'c9292' },
    ];

    for (const l of links) {
        let ncitTerm;

        // NCIt grouping term
        try {
            ncitTerm = await conn.getUniqueRecordBy({
                filters: {
                    AND: [
                        { source: { filters: { name: 'ncit' }, target: 'Source' } },
                        { sourceId: l.xRefSourceId },
                    ],
                },
                sort: orderPreferredOntologyTerms,
                target: 'Disease',
            });
        } catch (err) {
            logger.warn(`cannot find ${l.xRefSourceId} NCIt code. Make sure the NCIt loader has been run!`);
        }

        // CrossReferenceOf NCIt term
        if (ncitTerm && l.groupingTerm) {
            await conn.addRecord({
                content: {
                    in: rid(ncitTerm),
                    out: rid(l.groupingTerm),
                    source: rid(source),
                },
                existsOk: true,
                fetchExisting: false,
                target: 'CrossReferenceOf',
            });
            logger.info(`Linked grouping term ${l.groupingTerm.name} to ${l.xRefSourceId} NCIt code`);
        }
    }
};

/**
 * Uploads SubClassOf edges.
 *
 * Fetch oncotree tissue-specific terms, get terms directly connected to them
 * and link them all to either all solid/liquide tumors terms.
 *
 * @param {ApiConnection} conn the api connection object
 * @param {object} opt
 * @param {object} opt.allLiquid the all liquid tumors term record
 * @param {object} opt.allSolid the all solid tumors term record
 * @param {object} opt.graphkb the GraphKB source record
 * @param {object} opt.oncotree the OncoTree source record
 * @returns {Promise<Set>} the fetched/uploaded grouping edge's RIDs
 */
const uploadLinks = async (conn, {
    allLiquid,
    allSolid,
    graphkb,
    oncotree,
}) => {
    logger.info('Uploading SubClassOf edges to grouping terms...');
    const groupingEdges = new Set();

    // root tissue term
    const tissue = await conn.getUniqueRecordBy({
        filters: {
            AND: [
                { source: rid(oncotree) },
                { sourceId: 'tissue' },
            ],
        },
        neighbors: 2, // get whole in_SubClassOf.out records
        sort: orderPreferredOntologyTerms,
        target: 'Disease',
    });

    // specific tissues
    const tissues = tissue.in_SubClassOf
        .map((r) => r.out)
        .filter((r) => rid(r.source) === rid(oncotree));

    // grouping by solid/liquid tumors. Default to solid if not explicitly liquid
    const groups = {
        liquid: tissues.filter((r) => LIQUID_TISSUES.includes(r.sourceId)),
        solid: tissues.filter((r) => !LIQUID_TISSUES.includes(r.sourceId)),
    };

    // upload SubCLassOf edges to grouping terms
    for (const [group, records] of Object.entries(groups)) {
        for (const r of records) {
            // 1. Linking specific tissue terms
            try {
                // Add SubClasssOf to all solid/liquid tumors
                const newEdge = await conn.addRecord({
                    content: {
                        in: group === 'liquid' ? rid(allLiquid) : rid(allSolid),
                        out: rid(r),
                        source: rid(graphkb),
                    },
                    existsOk: true,
                    target: 'SubClassOf',
                });
                groupingEdges.add(rid(newEdge));
                logger.debug(`Linked ${r.sourceId} to all ${group} tumors`);
            } catch (err) {
                logger.warn(`Cannot link ${r.sourceId} to all ${group} tumors`);
            }

            // Extract incomming SubClassOf edges from children (first-level disease terms)
            for (const edgeRid of r.in_SubClassOf) {
                // 2. Linking child terms (1st gen. only)
                try {
                    // We only have the edge RID, not the node RID to which it is comming from,
                    // so we need to first query that edge.
                    const { result } = await conn.request({ uri: `SubClassOf/${String(edgeRid).replace('#', '')}` });

                    // Add SubClasssOf to all solid/liquid tumors
                    const newEdge = await conn.addRecord({
                        content: {
                            in: group === 'liquid' ? rid(allLiquid) : rid(allSolid),
                            out: rid(result.out),
                            source: rid(graphkb),
                        },
                        existsOk: true,
                        target: 'SubClassOf',
                    });
                    groupingEdges.add(rid(newEdge));
                    logger.debug(`Linked ${result.out} to all ${group} tumors`);
                } catch (err) {
                    logger.warn(`Cannot link child term of ${r.sourceId} to all ${group} tumors (term from edge ${edgeRid})`);
                }
            }
        }
    }

    logger.info(`Uploaded/fetched ${groupingEdges.size} SubClassOf edges to grouping terms`);
    return groupingEdges;
};

/**
 * Check if old grouping links remains.
 *
 * @param {ApiConnection} conn the api connection object
 * @param {object} opt
 * @param {object} opt.allLiquid the all liquid tumors term record
 * @param {object} opt.allSolid the all solid tumors term record
 * @param {Set} opt.groupingEdges the fetched/uploaded grouping edge's RIDs
 * @param {object} opt.source the oncotree source record
 */
const checkLinks = async (conn, {
    allLiquid,
    allSolid,
    groupingEdges,
    source,
}) => {
    // fetch all existing grouping links
    const result = await conn.getRecords({
        filters: { in: [rid(allLiquid), rid(allSolid)], op: 'IN' },
        target: 'SubClassOf',
    });

    const edges = new Set(
        result
            .filter((r) => r.out.source === rid(source))
            .map((r) => rid(r)),
    );
    const diff = new Set([...edges].filter((edge) => !groupingEdges.has(edge))); // Node16

    if (diff.size > 0) {
        logger.warn(`${diff} extra grouping SubClassOf edges found:`);

        for (const d of diff) {
            logger.warn(`- ${d}`);
        }
    } else {
        logger.info('No extra grouping SubClassOf edges found');
    }
};

/**
 * Upload grouping terms with exclusions (for OncoKB)
 *
 * @param {ApiConnection} conn the api connection object
 * @param {object} opt
 * @param {object} opt.allLiquid the all liquid tumors term record
 * @param {object} opt.allSolid the all solid tumors term record
 * @param {object} opt.cancer the cancer term record
 * @param {object} [opt.exclusions=EXCLUSIONS]
 * @param {Array} opt.exclusions.liquid exclusions on all liquid tumors
 * @param {Array} opt.exclusions.solid exclusions on all solid tumors
 * @param {object} opt.graphkb the graphkb source record
 * @param {object} opt.oncotree the oncotree source record
 */
const uploadExclusions = async (conn, {
    allLiquid,
    allSolid,
    cancer,
    exclusions = EXCLUSIONS,
    graphkb,
    oncotree,
}) => {
    const exclusionsPerTerm = [
        { exclusions: exclusions.liquid, groupingTerm: allLiquid },
        { exclusions: exclusions.solid, groupingTerm: allSolid },
    ];

    for (const el of exclusionsPerTerm) {
        const links = await conn.getRecords({
            filters: {
                AND: [
                    { in: rid(el.groupingTerm) },
                ],
            },
            target: 'SubClassOf',
        });

        for (const ex of el.exclusions) {
            const exclusionTerm = ex[0];
            const exclusionLinks = links.filter((x) => (
                rid(x.out.source) === rid(oncotree)
                && !ex[1].includes(x.out.sourceId)
            ));

            // creating the new excluding term
            const newNode = await conn.addRecord({
                content: {
                    name: exclusionTerm,
                    source: rid(graphkb),
                    sourceId: exclusionTerm,
                },
                existsOk: true,
                target: 'Disease',
            });
            logger.info(`Fetched/uploaded exclusion term '${exclusionTerm}'`);

            // linking to cancer term
            await conn.addRecord({
                content: {
                    in: rid(cancer),
                    out: rid(newNode),
                    source: rid(graphkb),
                },
                existsOk: true,
                fetchExisting: false,
                target: 'SubClassOf',
            });
            logger.info('Linked exclusion term to cancer (graphKB)');

            // linking to OncoTree disease terms
            for (const link of exclusionLinks) {
                await conn.addRecord({
                    content: {
                        in: rid(newNode),
                        out: rid(link.out),
                        source: rid(graphkb),
                    },
                    existsOk: true,
                    fetchExisting: false,
                    target: 'SubClassOf',
                });
                logger.info(`Linked term ${link.out.sourceId} to exclusion term '${exclusionTerm}'`);
            }
        }
    }
};

/**
 * Group each higher-level term from a specific tissue to either all solid or all liquid tumors,
 * given that the Oncotree ontology defines:
 * - a root 'tissue' term
 * - some specific tissues as immediate children (e.g. bone, liver, pancreas, etc.)
 * - a nested graph of terms under each specific tissues
 *
 * Grouping terms have to be tissue-specific.
 *
 * @param {ApiConnection} conn the api connection object
 * @param {object} opt
 * @param {object} opt.source the oncotree source record
 */
const grouping = async (conn, { source }) => {
    const graphkb = await conn.addSource(sources.graphkb);

    // fetch/upload the all solid/liquid tumors terms, and link to cancer term
    const cancer = await cancerTerm(conn, { source: graphkb });
    const allSolid = await groupingTerm(conn, { cancer, source: graphkb, term: 'all solid tumors' });
    const allLiquid = await groupingTerm(conn, { cancer, source: graphkb, term: 'all liquid tumors' });

    // link grouping terms to NCIt equivalent
    await linkToNcitGroupingTerms(conn, {
        allLiquid,
        allSolid,
        source: graphkb,
    });

    // upload oncotree links to grouping terms
    const groupingEdges = await uploadLinks(conn, {
        allLiquid,
        allSolid,
        graphkb,
        oncotree: source,
    });

    // check if old links remains
    await checkLinks(conn, {
        allLiquid,
        allSolid,
        groupingEdges,
        source,
    });

    // upload terms with exclusions (for OncoKB)
    await uploadExclusions(conn, {
        allLiquid,
        allSolid,
        cancer,
        graphkb,
        oncotree: source,
    });
};


module.exports = {
    EXCLUSIONS,
    LIQUID_TISSUES,
    cancerTerm,
    checkLinks,
    grouping,
    groupingTerm,
    linkToNcitGroupingTerms,
    uploadExclusions,
    uploadLinks,
};
