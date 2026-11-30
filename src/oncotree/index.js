/**
 * Module for Loading content from the oncotree web API
 * @module importer/oncotree
 */
const { util: { displayOntology } } = require('@bcgsc-pori/graphkb-schema');

const {
    aliasing,
    crossreferencing,
    deprecating,
    subclassing,
} = require('./edges');
const { grouping } = require('./groups');
const { convertRecordToQueryFilters, rid } = require('../graphkb');
const { logger } = require('../logging');
const { SOURCE_DEFN: { name: ncitName } } = require('../ncit');
const { oncotree: SOURCE_DEFN } = require('../sources');
const { requestWithRetry } = require('../util');

/** @typedef {import('../graphkb').ApiConnection} ApiConnection */


const BASE_URL = 'http://oncotree.mskcc.org/api';


/**
 * Fetch, format and sort OncoTree versions.
 *
 * @param {string} url the base url to use in connecting to oncotree
 * @returns {object[]} an array of version objects
*/
const getAllVersions = async (url) => {
    const versions = [];

    logger.info('Retrieving the oncotree metadata');

    const versionRecords = await requestWithRetry({
        json: true,
        method: 'GET',
        uri: `${url}/versions`,
    });

    for (const r of versionRecords) {
        if (/^oncotree_\d+_\d+_\d+$/.exec(r.api_identifier)) { // ignoring special release tags
            versions.push({
                apiKey: r.api_identifier,
                name: r.release_date,
                previous: undefined,
            });
        }
    }

    if (versions.length !== new Set(versions.map((r) => r.name)).size) {
        throw new Error('Expecting release_date to be unique. Found duplicates');
    }

    versions.sort((a, b) => a.name.localeCompare(b.name));

    for (let i = 1; i < versions.length; i++) {
        versions[i].previous = versions[i - 1].name; // no previous for 1st release (i=0)
    }

    // KBDEV-1613
    // TEMPORARY MESURE UNTIL KBDEV-1629 FIX
    const skipping = '2025-10-03';
    const index = versions.findIndex((obj) => obj.name === skipping);

    if (index !== -1) {
        versions.splice(index);
        logger.warn('******************************************************************************');
        logger.warn(`Skipping release ${skipping} and following ones. Temporary mesure (KBDEV-1629).`);
        logger.warn('******************************************************************************');
    }

    return versions;
};

/**
 * Fetch OncoTree records from a given version
 *
 * @param {string} version the version apiKey
 * @param {string} url the base url to use in connecting to oncotreeskipping
 * @returns {object[]} an array of records
 */
const getRecords = async (version, url) => {
    try {
        const records = await requestWithRetry({
            json: true,
            method: 'GET',
            uri: `${url}/tumorTypes?version=${version}`,
        });
        // sort for consistent ordering
        records.sort((a, b) => (
            a.level - b.level || a.code.localeCompare(b.code)
        ));

        return records;
    } catch (err) {
        logger.error(`${version} records cannot be retreived`);
        throw err;
    }
};

/**
 * Fetch, format and compile OncoTree records from all given versions.
 * Versions must be in historical ascending order.
 *
 * returns:
 * - recordsByVersionAndCode; {<version>:{<code>:{record}},...},...}
 * - versionsByCode; {<code>: [<version>,...],...}
 *
 * @param {object[]} versions an array of version objects
 * @param {string} url the base url to use in connecting to oncotree
 * @returns {object[]} recordsByVersionAndCode and versionsByCode
 */
const getAllRecords = async (versions, url) => {
    const recordsByVersionAndCode = {};
    const versionsByCode = {};

    for (const version of versions) {
        logger.info(
            `loading version ${version.name} [${version.apiKey}] (follows: ${
                version.previous
                    ? version.previous
                    : null
            })`,
        );
        const records = await getRecords(version.apiKey, url);

        // Adding root term TISSUE to each version
        if (records.length > 0) {
            records.push({
                code: 'TISSUE',
                externalReferences: [],
                history: [],
                name: 'Tissue',
                parent: '',
            });
        }

        // Formatting
        recordsByVersionAndCode[version.name] = Object.fromEntries(
            records.map((r) => [r.code.toLowerCase(), {
                _crossreferencing: r.externalReferences.NCI?.map((x) => x.toLowerCase()) || [],
                _deprecating: r.history.map((x) => x.toLowerCase()) || [],
                _subclassing: r.parent.toLowerCase(),
                displayName: displayOntology({
                    name: r.name.toLowerCase(),
                    sourceId: r.code.toLowerCase(),
                }),
                name: r.name.toLowerCase(),
                sourceId: r.code.toLowerCase(),
                sourceIdVersion: version.name,
            }]),
        );

        // Compiling
        for (const r of records) {
            const code = r.code.toLowerCase();

            if (!versionsByCode[code]) {
                versionsByCode[code] = [];
            }
            // 1st version sees all its codes added as nodes
            if (!version.previous) {
                versionsByCode[code].push(version.name);
                continue;
            }
            // following versions get only its new codes added as nodes
            if (versionsByCode[code].length === 0) {
                versionsByCode[code].push(version.name);
                continue;
            }

            // when the name of a term is changed from a following versions,
            // that code gets added again as ALIASED nodes (duplicating codes)
            const lastVersionName = versionsByCode[code].at(-1);
            const lastName = recordsByVersionAndCode[lastVersionName][code].name;

            if (r.name.toLowerCase() !== lastName) {
                versionsByCode[code].push(version.name);
            }
        }
    }

    return [recordsByVersionAndCode, versionsByCode];
};

/**
 * Use the oncotree REST API to pull down ontology information and then load it into the GraphKB API
 *
 * @param {object} opt options
 * @param {object} opt
 * @param {ApiConnection} opt.conn the GraphKB API connection object
 * @param {string} [opt.url=BASE_URL] the base url to use in connecting to oncotree
 */
const upload = async ({ conn, url = BASE_URL }) => {
    const source = await conn.addSource(SOURCE_DEFN);

    // OncoTree records
    const allVersions = await getAllVersions(url);
    const [recordsByVersionAndCode, versionsByCode] = await getAllRecords(allVersions, url);

    // Disease nodes
    const total = Object.values(versionsByCode).reduce((sum, arr) => sum + arr.length, 0);
    logger.info(`Uploading ${total} OncoTree Disease records`);

    const ridsByCode = {};
    let count = 0;

    for (const [code, versions] of Object.entries(versionsByCode)) {
        ridsByCode[code] = [];

        for (const version of versions) {
            count++;
            logger.info(`${count}/${total} - ${code}`);

            const record = recordsByVersionAndCode[version][code];
            const body = {
                name: record.name,
                source: rid(source),
                sourceId: record.sourceId,
            };
            const rec = await conn.addRecord({
                content: {
                    ...body,
                    displayName: record.displayName,
                    sourceIdVersion: record.sourceIdVersion,
                },
                fetchConditions: convertRecordToQueryFilters(body),
                target: 'Disease',
                upsert: true,
            });

            // tracking RIDs for edges
            ridsByCode[code].push(rid(rec));
        }
    }

    // Edges
    await subclassing(conn, {
        recordsByVersionAndCode,
        ridsByCode,
        source,
        versionsByCode,
    });
    await aliasing(conn, {
        recordsByVersionAndCode,
        ridsByCode,
        source,
        versionsByCode,
    });
    await deprecating(conn, {
        recordsByVersionAndCode,
        ridsByCode,
        source,
        versionsByCode,
    });
    await crossreferencing(conn, {
        recordsByVersionAndCode,
        ridsByCode,
        source,
        versionsByCode,
    });

    // Groups oncotree terms to all solid/liquid tumors
    await grouping(conn, { source });
};


module.exports = {
    SOURCE_DEFN,
    dependencies: [ncitName],
    getAllRecords,
    getAllVersions,
    getRecords,
    upload,
};
