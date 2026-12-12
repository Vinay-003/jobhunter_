import pool from '../../config/database.js';
import { deleteFile } from './supabaseStorage.js';

let running = false;

export async function processResumeFileDeletions(): Promise<void> {
  if (running) return;
  running = true;
  try {
    // Claim leases atomically so multiple web instances do not drain the same work.
    const { rows } = await pool.query<{ bucket: string; object_path: string }>(`
      UPDATE resume_file_deletions
      SET next_attempt_at = now() + interval '5 minutes'
      WHERE (bucket, object_path) IN (
        SELECT bucket, object_path FROM resume_file_deletions
        WHERE next_attempt_at <= now()
        ORDER BY next_attempt_at
        LIMIT 10 FOR UPDATE SKIP LOCKED
      )
      RETURNING bucket, object_path
    `);
    for (const row of rows) {
      try {
        const referenced = await pool.query(
          'SELECT 1 FROM resumes WHERE storage_bucket=$1 AND storage_object_path=$2 LIMIT 1',
          [row.bucket, row.object_path]
        );
        if (!referenced.rowCount) await deleteFile({ bucket: row.bucket, path: row.object_path, sha256: '' });
        await pool.query('DELETE FROM resume_file_deletions WHERE bucket=$1 AND object_path=$2', [row.bucket, row.object_path]);
      } catch {
        console.warn('[storage] Resume file deletion failed and will be retried');
      }
    }
  } catch {
    console.warn('[storage] Resume file deletion queue unavailable');
  } finally {
    running = false;
  }
}
