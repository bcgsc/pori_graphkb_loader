/* eslint-disable one-var */
const { orderPreferredOntologyTerms, rid } = require('../graphkb');
const { logger } = require('../logging');
const { SOURCE_DEFN: { name: ncitName } } = require('../ncit');

/** @typedef {import('../graphkb').ApiConnection} ApiConnection */


/**
 * For a given OncoTree code, provides an override
 * to the NCIt mappings with values in array.
 * Must be all lowercases.
 */
const NCI_XREF_OVERRIDES = new Map([
    // Specific tissues as cancer types
    ['adrenal_gland', []],
    ['ampulla_of_vater', []],
    ['bladder', []],
    ['blood', []],
    ['bone', []],
    ['bowel', []],
    ['brain', []],
    ['breast', []],
    ['biliary_tract', []],
    ['cervix', []],
    ['eye', []],
    ['head_neck', []],
    ['kidney', []],
    ['liver', []],
    ['lymph', []],
    ['lung', []],
    ['myeloid', []],
    ['other', []],
    ['ovary', []],
    ['pancreas', []],
    ['penis', []],
    ['peritoneum', []],
    ['pleura', []],
    ['pns', []],
    ['prostate', []],
    ['skin', []],
    ['soft_tissue', []],
    ['stomach', []],
    ['testis', []],
    ['thymus', []],
    ['thyroid', []],
    ['uterus', []],
    ['vulva', []],
    // KBDEV-1359/1370
    ['mt', []], // omitting c9305
    // KBDEV-1606
    ['sbwdnet', []], // ommiting c9461
    ['cecc', []], // ommiting c6344.
    ['uccc', []], // ommiting c6344.
    // Other.
    ['hdcn', ['c9294']], // Histiocytic and Dendritic Cell Neoplasm
]);


/**
 * Check if a Disease node needs one of its boolean prop to be set to true.
 * Returns false is the prop is already true.
 *
 * @param {ApiConnection} conn the GraphKB API connection object
 * @param {object} opt
 * @param {string} [opt.prop='alias'] the property to check
 * @param {string} opt.id the record id (RID)
 * @returns {Promise<boolean>} true if the record should be updated, false otherwise
 */
const needUpdate = async (conn, { prop = 'alias', id }) => {
    const { result } = await conn.request({ uri: `diseases/${id.replace('#', '')}` });
    return !result[prop];
};

/**
 * Given a sorted array and a target, returns the index
 * of the last element not greater than the target.
 *
 * Used to identify the referenced version of a code. Can be either
 * the same version if that code/name is new, or can be the latest uploaded.
 *
 * @param {string[]} arr a sorted array
 * @param {string} target an element to compare
 */
const lastNoGreaterIdx = (arr, target) => (
    arr.reduce((prev, curr, idx) => (
        curr <= target
            ? idx
            : prev
    ), -1)
);

/**
 * Add SubClassOf edges between nodes.
 *
 * @param {ApiConnection} conn the GraphKB API connection object
 * @param {object} opt
 * @param {object} opt.recordsByVersionAndCode
 * @param {object} opt.ridsByCode
 * @param {object} opt.source the oncotree source record
 * @param {object} opt.versionsByCode
 */
const subclassing = async (conn, {
    recordsByVersionAndCode,
    ridsByCode,
    source,
    versionsByCode,
}) => {
    logger.info('Adding SubClassOf edges...');
    const cache = new Set();

    for (const [version, codes] of Object.entries(recordsByVersionAndCode)) {
        for (const [code, r] of Object.entries(codes)) {
            // child node
            const childVersionIndex = lastNoGreaterIdx(
                versionsByCode[code],
                version,
            );
            const childRid = ridsByCode[code][childVersionIndex];

            // parent node
            const parentCode = r._subclassing; // string, not an array

            if (!parentCode) { continue; }
            const parentVersionIndex = lastNoGreaterIdx(
                versionsByCode[parentCode],
                version,
            );
            const parentRid = ridsByCode[parentCode][parentVersionIndex];

            // caching
            if (cache.has(`${childRid}${parentRid}`)) {
                continue;
            }
            cache.add(`${childRid}${parentRid}`);

            // edge
            await conn.addRecord({
                content: {
                    in: parentRid,
                    out: childRid,
                    source: rid(source),
                },
                existsOk: true,
                fetchExisting: false,
                target: 'SubClassOf',
            });
            logger.info(`- ${code} SubClassOf ${parentCode}`);
        }
    }
};

/**
 * Add AliasOf edges between nodes.
 * Update alias property on aliasing nodes.
 *
 * @param {ApiConnection} conn the GraphKB API connection object
 * @param {object} opt
 * @param {object} opt.recordsByVersionAndCode
 * @param {object} opt.ridsByCode
 * @param {object} opt.source the oncotree source record
 * @param {object} opt.versionsByCode
 */
const aliasing = async (conn, {
    recordsByVersionAndCode,
    ridsByCode,
    source,
    versionsByCode,
}) => {
    logger.info('Adding AliasOf edges...');

    for (const [code, rids] of Object.entries(ridsByCode)) {
        for (let i = 0; i < rids.length; i++) {
            if (i === 0) { continue; }

            const aliasingRid = rids[i - 1]; // aliasing node
            const aliasedRid = rids[i]; // aliased node

            await conn.addRecord({
                content: {
                    in: aliasedRid,
                    out: aliasingRid,
                    source: rid(source),
                },
                existsOk: true,
                fetchExisting: false,
                target: 'AliasOf',
            });
            logger.info(`- ${code} AliasOf ${code}`);

            // flagging the node
            const aliasingVersion = versionsByCode[code][i - 1];
            const aliasingRecord = recordsByVersionAndCode[aliasingVersion][code];

            if (await needUpdate(conn, { id: aliasingRid, prop: 'alias' })) { // KBDEV-1635
                await conn.updateRecord('Disease', aliasingRid, {
                    alias: true,
                    displayName: aliasingRecord.displayName, // needs preserving
                });
            }
        }
    }
};

/**
 * Add DeprecatedBy edges between nodes.
 * Update deprecated property on deprecated nodes.
 *
 * @param {ApiConnection} conn the GraphKB API connection object
 * @param {object} opt
 * @param {object} opt.recordsByVersionAndCode
 * @param {object} opt.ridsByCode
 * @param {object} opt.source the oncotree source record
 * @param {object} opt.versionsByCode
 */
const deprecating = async (conn, {
    recordsByVersionAndCode,
    ridsByCode,
    source,
    versionsByCode,
}) => {
    logger.info('Adding DeprecatedBy edges...');
    const cache = new Set();

    for (const [version, codes] of Object.entries(recordsByVersionAndCode)) {
        for (const [code, r] of Object.entries(codes)) {
            // deprecating node
            const deprecatingVersionIndex = lastNoGreaterIdx(
                versionsByCode[code],
                version,
            );
            const deprecatingRid = ridsByCode[code][deprecatingVersionIndex];

            for (const deprecatedCode of r._deprecating) {
                if (deprecatedCode === code) { // e.g. SPCC vs SpCC, after lowercasing on both sides
                    continue;
                }
                // deprecated node
                let deprecatedVersionIndex;
                let deprecatedRid;

                try {
                    deprecatedVersionIndex = lastNoGreaterIdx(
                        versionsByCode[deprecatedCode],
                        version,
                    );
                    deprecatedRid = ridsByCode[deprecatedCode][deprecatedVersionIndex];
                } catch (err) {
                    if (deprecatedCode !== 'mft') { // from oncotree legacy 1.1 (not uploaded)
                        logger.error(`Cannot deprecate. Previous Code (${deprecatedCode}) not found`);
                    }
                    continue;
                }

                // caching
                if (cache.has(`${deprecatedRid}${deprecatingRid}`)) {
                    continue;
                }
                cache.add(`${deprecatedRid}${deprecatingRid}`);

                // edge
                await conn.addRecord({
                    content: {
                        in: deprecatingRid,
                        out: deprecatedRid,
                        source: rid(source),
                    },
                    existsOk: true,
                    fetchExisting: false,
                    target: 'DeprecatedBy',
                });
                logger.info(`- ${deprecatedCode} DeprecatedBy ${code}`);

                // flagging the node
                const deprecatedVersion = versionsByCode[deprecatedCode][deprecatedVersionIndex];
                const deprecatedRecord = recordsByVersionAndCode[deprecatedVersion][deprecatedCode];

                if (await needUpdate(conn, { id: deprecatedRid, prop: 'deprecated' })) { // KBDEV-1635
                    await conn.updateRecord('Disease', deprecatedRid, {
                        deprecated: true,
                        displayName: deprecatedRecord.displayName, // needs preserving
                    });
                }
            }
        }
    }
};

/**
 * Add DeprecatedBy edges between nodes.
 * Update deprecated property on deprecated nodes.
 *
 * @param {ApiConnection} conn the GraphKB API connection object
 * @param {object} opt
 * @param {object} opt.recordsByVersionAndCode
 * @param {object} opt.ridsByCode
 * @param {object} opt.source the oncotree source record
 * @param {object} opt.versionsByCode
 */
const crossreferencing = async (conn, {
    recordsByVersionAndCode,
    ridsByCode,
    source,
    versionsByCode,
}) => {
    const ncitMissingRecords = new Set();
    const cache = new Set();
    let ncitSource;

    try {
        ncitSource = await conn.getUniqueRecordBy({
            filters: { name: ncitName },
            target: 'Source',
        });
        logger.info('Adding crossReferenceOf edges...');
    } catch (err) {
        logger.warn('cannot find ncit source. Will not be able to generate cross-reference links');
        return;
    }

    for (const [version, codes] of Object.entries(recordsByVersionAndCode)) {
        for (const [code, r] of Object.entries(codes)) {
            // referencing node
            const referencingVersionIndex = lastNoGreaterIdx(
                versionsByCode[code],
                version,
            );
            const referencingRid = ridsByCode[code][referencingVersionIndex];


            // Hardcoded overrides
            let xrefs = r._crossreferencing;

            if (NCI_XREF_OVERRIDES.has(code)) {
                xrefs = NCI_XREF_OVERRIDES.get(code);
            }

            for (const xref of xrefs) {
                if (ncitMissingRecords.has(xref)) { continue; }

                // caching
                if (cache.has(`${referencingRid}${xref}`)) {
                    continue;
                }
                cache.add(`${referencingRid}${xref}`);

                // referenced node
                let referencedRid;

                try {
                    const record = await conn.getUniqueRecordBy({
                        filters: {
                            AND: [
                                { source: rid(ncitSource) },
                                { sourceId: xref },
                            ],
                        },
                        sort: orderPreferredOntologyTerms,
                        target: 'Disease',
                    });
                    referencedRid = rid(record);
                } catch (err) {
                    ncitMissingRecords.add(xref);
                    logger.warn(err);
                    continue;
                }

                // edge
                await conn.addRecord({
                    content: {
                        in: referencedRid,
                        out: referencingRid,
                        source: rid(source),
                    },
                    existsOk: true,
                    fetchExisting: false,
                    target: 'crossReferenceOf',
                });
                logger.info(`- ${code} crossReferenceOf ${xref}`);
            }
        }
    }

    if (ncitMissingRecords.size) {
        logger.warn(`Unable to retrieve ${ncitMissingRecords.size} ncit records for linking`);
    } else {
        logger.info('All ncit records has been successfully retreived for linking');
    }
};


module.exports = {
    NCI_XREF_OVERRIDES,
    aliasing,
    crossreferencing,
    deprecating,
    lastNoGreaterIdx,
    subclassing,
};
