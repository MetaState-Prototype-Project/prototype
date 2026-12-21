import type { DbService } from "../db/db.service";
import { deserializeValue } from "../db/schema";
import type { EName, GroupResolver } from "./types";

/**
 * Ontologies whose records describe a group and its participants.
 *
 * `550e8400-…-440003` is shared by Group and Chat, which is why membership is
 * read from whichever participant field a record happens to carry rather than
 * from one fixed key.
 */
export const GROUP_ONTOLOGIES = [
    "550e8400-e29b-41d4-a716-446655440003",
    "a8bfb7cf-3200-4b25-9ea9-ee41100f212e",
];

/**
 * Fields that hold participants. Different platforms mapped the same idea onto
 * different keys, and a group's members are the union of all of them.
 */
export const MEMBER_FIELDS = [
    "members",
    "memberIds",
    "participants",
    "participantIds",
    "admins",
    "owner",
];

/**
 * The fields a record uses to name the party it describes: a group record
 * names its group, a profile record names its owner. Both spellings occur.
 */
const ENAME_FIELDS = ["ename", "eName"];

function isEName(value: unknown): value is EName {
    return (
        typeof value === "string" && value.startsWith("@") && value.length > 1
    );
}

/**
 * Resolves a group eName to its members' eNames.
 *
 * A participant list may name a member either by their eName or by the id of
 * their profile record — platforms mapped it both ways — so both are accepted
 * and an id is followed to the eName behind it.
 */
export class GroupMembershipService implements GroupResolver {
    constructor(private db: DbService) {}

    async membersOf(group: EName): Promise<EName[]> {
        if (!isEName(group)) return [];

        // Seek the group ontologies in the index. Left to its statistics, the
        // planner sometimes scans the whole index and filters instead.
        //
        // A group record is one that names the group in its own `ename`
        // field, wherever it is stored. Merely sitting in a vault is not
        // enough: a person's vault holds copies of every Chat they are in, and
        // reading those as the person's "group" would hand a grant made to
        // that person to all of their chat partners. A keyed vault belongs to
        // a person, never to a group, so it is refused outright.
        const result = await this.db.runQuery(
            `
            MATCH (m:MetaEnvelope)
            USING INDEX SEEK m:MetaEnvelope(ontology)
            WHERE m.ontology IN $ontologies
              AND EXISTS {
                MATCH (m)-[:LINKS_TO]->(n:Envelope)
                WHERE n.ontology IN $enameFields AND n.value = $group
              }
              AND NOT EXISTS {
                MATCH (u:User { eName: $group })
                WHERE size(coalesce(u.publicKeys, [])) > 0
              }
            MATCH (m)-[:LINKS_TO]->(e:Envelope)
            WHERE e.ontology IN $memberFields
            RETURN collect({ value: e.value, valueType: e.valueType }) AS entries
            `,
            {
                ontologies: GROUP_ONTOLOGIES,
                group,
                enameFields: ENAME_FIELDS,
                memberFields: MEMBER_FIELDS,
            },
        );

        const raw: string[] = [];
        for (const record of result.records) {
            for (const entry of record.get("entries") ?? []) {
                collectEntries(entry, raw);
            }
        }
        if (raw.length === 0) return [];

        const enames = new Set<EName>();
        const ids: string[] = [];
        for (const entry of raw) {
            if (isEName(entry)) enames.add(entry);
            else ids.push(entry);
        }

        for (const resolved of await this.enamesForProfileIds(ids)) {
            enames.add(resolved);
        }
        return [...enames];
    }

    /**
     * Follows profile record ids to the eNames behind them, in one query.
     *
     * The same profile syncs into several vaults under one id, and stray
     * copies turn up in unrelated vaults, so the vault a copy sits in does not
     * reliably identify the subject. A record's own `ename` field is used when
     * the copies state one; the vault is used only when every copy sits in
     * the same one. An id whose copies disagree is ambiguous and resolves to
     * nobody, so a grant is never handed to the wrong person.
     */
    async enamesForProfileIds(ids: string[]): Promise<EName[]> {
        if (ids.length === 0) return [];

        const result = await this.db.runQuery(
            `
            MATCH (m:MetaEnvelope)
            WHERE m.id IN $ids
            OPTIONAL MATCH (m)-[:LINKS_TO]->(e:Envelope)
            WHERE e.ontology IN $enameFields
            RETURN m.id AS id, m.eName AS ownerEName, e.value AS statedEName
            `,
            { ids, enameFields: ENAME_FIELDS },
        );

        const byId = new Map<string, { stated: Set<EName>; owners: Set<EName> }>();
        for (const record of result.records) {
            const id = record.get("id");
            let entry = byId.get(id);
            if (!entry) {
                entry = { stated: new Set(), owners: new Set() };
                byId.set(id, entry);
            }
            const stated = record.get("statedEName");
            const owner = record.get("ownerEName");
            if (isEName(stated)) entry.stated.add(stated);
            if (isEName(owner)) entry.owners.add(owner);
        }

        const enames: EName[] = [];
        for (const { stated, owners } of byId.values()) {
            const candidates = stated.size > 0 ? stated : owners;
            if (candidates.size === 1) enames.push([...candidates][0]);
        }
        return enames;
    }
}

/**
 * Participant fields hold a single value or a list, and a list of strings may
 * have been stored as a JSON blob. Everything is flattened to plain strings.
 */
function collectEntries(
    entry: { value: unknown; valueType: unknown },
    into: string[],
): void {
    const value =
        typeof entry?.valueType === "string"
            ? deserializeValue(entry.value, entry.valueType)
            : entry?.value;

    const push = (v: unknown) => {
        if (typeof v === "string" && v.length > 0) into.push(v);
    };

    if (Array.isArray(value)) value.forEach(push);
    else push(value);
}
