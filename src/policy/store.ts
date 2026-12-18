import type { Db } from "../db/db.js";
import type { ProfileToolRow } from "./grants.js";

/**
 * The one query that turns "who is this user" into profile rows: profiles assigned to the user and
 * to any group the user belongs to. Used by the data plane (to authorise) and by the management UI
 * (to preview), so what an admin previews is exactly what the server enforces.
 */
export function loadGrantRows(db: Db, userId: string): Promise<ProfileToolRow[]> {
  return db.query<ProfileToolRow>(
    `select pt.tool_name, pt.fields, pt.masks, pt.max_records
       from profile_tools pt
       join assignments a on a.profile_id = pt.profile_id
      where (a.subject_type = 'user' and a.subject_id = $1)
         or (a.subject_type = 'group' and a.subject_id in
              (select group_id from user_groups where user_id::text = $1))`,
    [userId],
  );
}
