import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import pool from '../../config/database.js';
import { generateResumePdf, type StructuredResumeData } from '../pdf/pdfGenerator.js';
import {
  generateTailorSuggestions,
  validateSuggestionGuardrail,
  buildCandidateSkillWhitelist,
  type CandidateContext,
  type JobContext,
  type TailorSuggestion,
} from './suggestionService.js';
import { parsePdfBuffer, type ParsedDocument } from '../parsing/pdfParser.js';
import {
  buildResumeProfile,
  buildParsedResumeSections,
  PROFILE_VERSION,
  type ResumeProfile,
} from '../parsing/resumeProfile.js';
import { scoreReadiness, VERSION as SCORER_VERSION } from '../ats/readinessScorer.js';
import { parseJdWithOptionalModel } from '../jd/jdModelExtractor.js';
import { rankJob } from '../jobs/ranking.js';
import type { NormalizedJob } from '../../providers/jobs/JobProvider.js';
import { uploadFile, downloadFile } from '../storage/supabaseStorage.js';

async function loadResumeBuffer(resumeRow: any): Promise<Buffer> {
  const bucket = resumeRow.storage_bucket || 'resumes';
  const objectPath = resumeRow.storage_object_path || resumeRow.file_path;
  if (!objectPath) {
    throw new Error('Resume has no storage path');
  }
  const data = await downloadFile({ bucket, path: objectPath, sha256: '' });
  return Buffer.from(data);
}

/**
 * Convert parsed sections and profile into StructuredResumeData
 */
export function extractStructuredResumeData(
  parsedDoc: ParsedDocument,
  profile: ResumeProfile
): StructuredResumeData {
  const sectionsData = buildParsedResumeSections(parsedDoc, profile);
  const contact = sectionsData.contactInfo || {};
  const linksList = Array.isArray(contact.links) ? contact.links : [];

  // Phone regex supporting both US and Indian (+91) formats
  const phone = contact.phone || parsedDoc.normalizedText.match(/(?:\+91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}|(?:\+?\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/)?.[0] || null;

  // Find summary
  const summarySection = sectionsData.parsedSections.find(
    (s) => s.heading.toLowerCase().includes('summary') || s.title.toLowerCase().includes('summary')
  );
  const summary = summarySection?.content || summarySection?.text || profile.summary || null;

  // Skills
  const skills = profile.skills && profile.skills.length > 0 ? profile.skills : [];

  // Experience
  const experience = (profile.experience || []).map((exp) => {
    let bullets = exp.bullets ? exp.bullets.map((b) => (typeof b === 'string' ? b : b.text)) : [];
    if (exp.description) {
      const descBullets = exp.description.split(/(?<=[.!?])\s+(?=[A-Z])/).map((s) => s.trim()).filter((s) => s.length > 15);
      if (descBullets.length > bullets.length) bullets = descBullets;
    }
    return {
      title: exp.title || 'Role',
      company: exp.company || '',
      date: [exp.startDate, exp.endDate || (exp.isCurrent ? 'Present' : '')].filter(Boolean).join(' – '),
      startDate: exp.startDate,
      endDate: exp.endDate,
      description: exp.description,
      bullets,
    };
  });

  // Projects
  const projects = (profile.projects || []).map((proj) => {
    let bullets = proj.bullets ? proj.bullets.map((b) => (typeof b === 'string' ? b : b.text)) : [];
    if (proj.description) {
      const descBullets = proj.description.split(/(?<=[.!?])\s+(?=[A-Z])/).map((s) => s.trim()).filter((s) => s.length > 15);
      if (descBullets.length > bullets.length) bullets = descBullets;
    }
    return {
      title: proj.title || 'Project',
      description: proj.description,
      bullets,
    };
  });

  // Education
  const education = (profile.education || []).map((edu) => ({
    degree: [edu.degree, edu.field].filter(Boolean).join(' in ') || 'Degree',
    institution: edu.institution || '',
    year: edu.year || '',
    raw: edu.raw,
  }));

  return {
    contactInfo: {
      name: contact.name,
      title: contact.title,
      email: contact.email,
      phone,
      location: contact.location || 'Gandhinagar, Gujarat',
      linkedin: linksList.find((l) => l.toLowerCase().includes('linkedin')) || 'LinkedIn',
      github: linksList.find((l) => l.toLowerCase().includes('github')) || 'GitHub',
      website: linksList.find((l) => !l.toLowerCase().includes('linkedin') && !l.toLowerCase().includes('github')) || (parsedDoc.normalizedText.match(/portfolio/i) ? 'Portfolio' : undefined),
    },
    summary,
    skills,
    experience,
    projects,
    education,
  };
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(val: string): boolean {
  return typeof val === 'string' && UUID_REGEX.test(val);
}

function toNormalizedJob(jobRow: any, jobDescription: string): NormalizedJob {
  return {
    id: jobRow.id,
    source: jobRow.source || 'db',
    externalId: jobRow.external_id || jobRow.id,
    title: jobRow.title || '',
    company: jobRow.company || '',
    location: jobRow.location || null,
    description: jobDescription,
    url: jobRow.url || null,
    salary: jobRow.salary || null,
    postedAt: jobRow.posted_at || null,
    workMode: jobRow.work_mode || (jobRow as any).workMode || null,
    descriptionQuality: (jobRow.description_quality || (jobRow as any).descriptionQuality || 'full') as any,
    providerSkills: jobRow.provider_skills || (jobRow as any).providerSkills || [],
  };
}

async function loadScoredJob(userId: string, resumeId: string, jobId: string, runId: unknown) {
  if (runId === undefined) {
    const result = await pool.query('SELECT * FROM jobs WHERE id=$1', [jobId]);
    return { job: result.rows[0], preferences: await getUserSearchPreferences(userId) };
  }
  if (typeof runId !== 'string' || !isUuid(runId)) return { job: null, preferences: undefined };
  const result = await pool.query(`SELECT r.job_snapshot_json, rr.preferences_snapshot_json, rr.query_plan_json
    FROM recommendations r JOIN recommendation_runs rr ON rr.id=r.run_id
    WHERE rr.id=$1 AND rr.user_id=$2 AND rr.resume_id=$3 AND r.job_id=$4 AND rr.status='completed'`,
    [runId, userId, resumeId, jobId]);
  const row = result.rows[0];
  if (!row) return { job: null, preferences: undefined };
  return {
    job: { ...row.job_snapshot_json, id: jobId },
    preferences: { ...row.preferences_snapshot_json,
      targetRoles: row.query_plan_json?.searchRoles ?? row.preferences_snapshot_json?.targetRoles },
  };
}

async function getUserSearchPreferences(userId: string) {
  try {
    const prefRes = await pool.query('SELECT * FROM user_job_preferences WHERE user_id=$1 LIMIT 1', [userId]);
    const pref = prefRes.rows[0];
    if (!pref) return undefined;
    return {
      targetRoles: pref.target_roles || null,
      locations: pref.locations || null,
      workModes: pref.work_modes || null,
      emphasizedSkills: pref.target_skills || null,
    };
  } catch {
    return undefined;
  }
}

/**
 * POST /api/v1/resumes/:resumeId/tailor/:jobId/suggestions
 * Generates tailor suggestions with zero user prompt.
 */
export async function getTailorSuggestionsHandler(req: Request, res: Response) {
  const userId = String((req as any).user?.id);
  const { resumeId, jobId } = req.params;

  if (!isUuid(resumeId) || !isUuid(jobId)) {
    return res.status(400).json({ success: false, message: 'Invalid resumeId or jobId: must be a valid UUID' });
  }

  try {
    // 1. Fetch base master resume to guarantee a clean starting point
    const rRes = await pool.query('SELECT * FROM resumes WHERE id=$1 AND user_id=$2', [resumeId, userId]);
    const resumeRow = rRes.rows[0];
    if (!resumeRow) return res.status(404).json({ success: false, message: 'Resume not found' });

    // 2. Fetch job
    const { job: jobRow, preferences: searchPreferences } = await loadScoredJob(userId, resumeId, jobId, req.body?.runId);
    if (!jobRow) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    const jobDescription = jobRow.description || jobRow.job_description || jobRow.snippet || '';
    const parsedJd = await parseJdWithOptionalModel(jobDescription);

    // 3. Load & parse base resume
    const resumeBuf = await loadResumeBuffer(resumeRow);
    const parsedDoc = await parsePdfBuffer(resumeBuf);
    const profile = buildResumeProfile(parsedDoc);
    const sectionsData = buildParsedResumeSections(parsedDoc, profile);

    // 4. Compute current rank & identify specific gaps
    const normalizedJob = toNormalizedJob(jobRow, jobDescription);
    const rank = await rankJob(profile, normalizedJob, { preferences: searchPreferences, ownerId: userId }).catch(() => null);
    const responsibilityMatches = rank?.scoreDetails?.responsibilityMatches || [];
    const unmatchedResponsibilities = responsibilityMatches
      .filter((r: any) => !r.supported || (typeof r.similarity === 'number' && r.similarity < 0.40))
      .map((r: any) => r.responsibility);
    const missingSkills = (rank?.missingSkills && rank.missingSkills.length > 0)
      ? rank.missingSkills
      : parsedJd.requiredSkills || [];

    const candidateContext: CandidateContext = {
      resumeText: parsedDoc.normalizedText,
      profile,
      parsedSections: sectionsData.parsedSections,
    };

    const jobContext: JobContext = {
      id: jobId,
      title: jobRow.title || parsedJd.title || 'Role',
      company: jobRow.company || '',
      requiredSkills: parsedJd.requiredSkills,
      preferredSkills: parsedJd.preferredSkills,
      responsibilities: parsedJd.responsibilities,
      description: jobDescription,
      unmatchedResponsibilities: unmatchedResponsibilities.length ? unmatchedResponsibilities : parsedJd.responsibilities.slice(0, 7),
      missingSkills,
    };

    // 5. Generate suggestions (zero prompt needed from user, targeted at gaps)
    const suggestions = await generateTailorSuggestions(candidateContext, jobContext);

    return res.json({
      success: true,
      jobId,
      resumeId,
      suggestions,
    });
  } catch (err: any) {
    console.error('[tailorController] getTailorSuggestionsHandler error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to generate suggestions' });
  }
}

/**
 * POST /api/v1/resumes/:resumeId/tailor/:jobId/apply-suggestion
 * Applies approved suggestion, updates PDF, uploads to job-isolated storage,
 * and recalculates ATS Readiness & Semantic Similarity scores.
 */
export async function applySuggestionHandler(req: Request, res: Response) {
  const userId = String((req as any).user?.id);
  const { resumeId, jobId } = req.params;

  if (!isUuid(resumeId) || !isUuid(jobId)) {
    return res.status(400).json({ success: false, message: 'Invalid resumeId or jobId: must be a valid UUID' });
  }

  const { suggestionId, acceptedText, section, itemIndex = 0, bulletIndex = 0, originalText } = req.body;

  if (!acceptedText || typeof acceptedText !== 'string' || acceptedText.trim().length === 0) {
    return res.status(400).json({ success: false, message: 'acceptedText is required' });
  }

  try {
    // 1. Fetch base master resume & job
    const rRes = await pool.query('SELECT * FROM resumes WHERE id=$1 AND user_id=$2', [resumeId, userId]);
    const resumeRow = rRes.rows[0];
    if (!resumeRow) return res.status(404).json({ success: false, message: 'Resume not found' });

    const { job: jobRow, preferences: searchPreferences } = await loadScoredJob(userId, resumeId, jobId, req.body?.runId);
    if (!jobRow) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    const jobDescription = jobRow.description || jobRow.job_description || jobRow.snippet || '';

    // 2. Load current resume content & profile
    const currentBuf = await loadResumeBuffer(resumeRow);
    const currentParsedDoc = await parsePdfBuffer(currentBuf);
    const currentProfile = buildResumeProfile(currentParsedDoc);

    // 3. Programmatic Whitelist Guardrail verification
    const whitelist = buildCandidateSkillWhitelist(currentParsedDoc.normalizedText, currentProfile);
    const guard = validateSuggestionGuardrail(originalText || '', acceptedText, whitelist);
    if (!guard.valid) {
      return res.status(400).json({
        success: false,
        message: `Suggestion rejected by integrity guardrail: introduces unpossessed skills (${guard.introducedUnpossessedSkills.join(
          ', '
        )})`,
        unpossessedSkills: guard.introducedUnpossessedSkills,
      });
    }

    // 4. Check for existing tailored resume for this user & job to establish true baseline
    const existingTailored = await pool.query(
      `SELECT * FROM resumes WHERE user_id=$1 AND job_id=$2 AND parent_resume_id=$3 ORDER BY created_at DESC LIMIT 1`,
      [userId, jobId, resumeRow.parent_resume_id ?? resumeRow.id]
    );

    const targetSeniority = (currentProfile.seniority as any) || undefined;
    const normalizedJob = toNormalizedJob(jobRow, jobDescription);

    const baselineDoc = existingTailored.rows[0]
      ? await parsePdfBuffer(await loadResumeBuffer(existingTailored.rows[0]))
      : currentParsedDoc;
    const baselineProfile = existingTailored.rows[0] ? buildResumeProfile(baselineDoc) : currentProfile;
    const baselineAtsScore = scoreReadiness(baselineDoc, baselineProfile, targetSeniority).score;
    const baselineSemanticScore = (await rankJob(baselineProfile, normalizedJob, {
      preferences: searchPreferences, ownerId: userId
    })).fitScore;

    const previousScores = {
      atsScore: baselineAtsScore,
      semanticScore: baselineSemanticScore,
    };

    // 5. Build and update structured resume data (incrementally build on this job's existing tailored version if present)
    let structured: StructuredResumeData;
    if (existingTailored.rows[0]?.tailored_content_json && typeof existingTailored.rows[0].tailored_content_json === 'object') {
      structured = existingTailored.rows[0].tailored_content_json as StructuredResumeData;
    } else if (resumeRow.tailored_content_json && typeof resumeRow.tailored_content_json === 'object') {
      structured = resumeRow.tailored_content_json as StructuredResumeData;
    } else {
      structured = extractStructuredResumeData(currentParsedDoc, currentProfile);
    }

    // Apply the edit with whitespace-normalized resilient matching
    const normalizeText = (s: string) => s.replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim().toLowerCase();
    const normOrig = originalText ? normalizeText(originalText) : '';
    const targetSection = section || 'experience';

    if (targetSection === 'experience' || targetSection === 'projects') {
      const items = structured[targetSection] ?? [];
      const item = items[itemIndex];
      if (!item || !normOrig) {
        return res.status(409).json({ success: false, message: 'The selected bullet changed. Refresh suggestions and try again.' });
      }
      const matches = (item.bullets ?? []).flatMap((bullet, index) =>
        normalizeText(bullet) === normOrig ? [index] : []
      );
      const index = typeof bulletIndex === 'number' && matches.includes(bulletIndex)
        ? bulletIndex
        : matches.length === 1 ? matches[0] : undefined;
      if (index === undefined) {
        return res.status(409).json({ success: false, message: 'The selected bullet changed. Refresh suggestions and try again.' });
      }
      item.bullets![index] = acceptedText.trim();
    } else if (targetSection === 'summary') {
      structured.summary = acceptedText.trim();
    }

    // 6. Generate updated ATS-compliant PDF
    const updatedPdfBuffer = await generateResumePdf(structured);
    const updatedParsedDoc = await parsePdfBuffer(updatedPdfBuffer);
    const updatedProfile = buildResumeProfile(updatedParsedDoc);

    // 7. Recalculate new scores
    const newReadiness = scoreReadiness(updatedParsedDoc, updatedProfile, targetSeniority);
    const newRank = await rankJob(updatedProfile, normalizedJob, { preferences: searchPreferences, ownerId: userId });
    const newSemanticScore = newRank.fitScore;

    const updatedScores = {
      atsScore: newReadiness.score,
      semanticScore: newSemanticScore,
    };

    const scoreDelta = {
      atsDelta: updatedScores.atsScore - previousScores.atsScore,
      semanticDelta: updatedScores.semanticScore - previousScores.semanticScore,
    };

    // 8. Upload to Supabase Storage with Job Isolation
    const tailoredResumeId = crypto.randomUUID();
    const safeJobTitle = (jobRow.title || 'role').toLowerCase().replace(/[^a-z0-9]/g, '_').slice(0, 40);
    const filename = `tailored_${safeJobTitle}_resume.pdf`;

    const storageRef = await uploadFile(userId, tailoredResumeId, updatedPdfBuffer, filename, {
      jobId,
    });

    const sha256 = crypto.createHash('sha256').update(updatedPdfBuffer).digest('hex');
    const parserVersion = PROFILE_VERSION;

    const analysisId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // 9. Insert into resumes table
      await client.query(
        `INSERT INTO resumes (
          id, user_id, original_filename, storage_bucket, storage_object_path,
          sha256, file_size_bytes, page_count, parser_version, processing_status,
          is_latest, job_id, parent_resume_id, tailored_content_json
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ready', false, $10, $11, $12)`,
        [
          tailoredResumeId,
          userId,
          filename,
          storageRef.bucket,
          storageRef.path,
          sha256,
          updatedPdfBuffer.length,
          updatedParsedDoc.layoutSignals.pageCount || 1,
          parserVersion,
          jobId,
          resumeRow.parent_resume_id || resumeRow.id,
          JSON.stringify(structured),
        ]
      );

      // 10. Insert into resume_profiles table
      await client.query(
        `INSERT INTO resume_profiles (resume_id, profile_json, profile_version)
         VALUES ($1, $2, $3)
         ON CONFLICT (resume_id) DO UPDATE SET profile_json = $2, profile_version = $3, updated_at = now()`,
        [tailoredResumeId, JSON.stringify(updatedProfile), parserVersion]
      );

      // 11. Save snapshot in analyses table
      const breakdown = {
        readiness: newReadiness.breakdown,
        jdMatch: newRank.breakdown,
        fitScoreDetails: newRank.scoreDetails,
        scoreDelta,
      };
      const evidence = {
        rules: newReadiness.rules,
        findings: newReadiness.findings,
        responsibilityCoverage: newRank?.scoreDetails?.responsibilityMatches || [],
        appliedSuggestionId: suggestionId,
        verifiedSkillsUsed: guard.verifiedSkillsUsed,
      };

        await client.query(
          `INSERT INTO analyses (
            id, user_id, resume_id, job_id, analysis_type, readiness_score, jd_match_score,
            score_breakdown_json, evidence_json, scorer_version, parser_version,
            result_schema_version, profile_version, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
          [
            analysisId,
            userId,
            tailoredResumeId,
            jobId,
            'tailored_match',
            updatedScores.atsScore,
            updatedScores.semanticScore,
            JSON.stringify(breakdown),
            JSON.stringify(evidence),
            SCORER_VERSION,
            parserVersion,
            1,
            parserVersion,
            createdAt,
          ]
        );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      await client.query(
        'INSERT INTO resume_file_deletions (bucket, object_path) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [storageRef.bucket, storageRef.path]
      ).catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    return res.json({
      success: true,
      tailoredResumeId,
      storagePath: storageRef.path,
      previousScores,
      updatedScores,
      scoreDelta,
      updatedBreakdown: newRank?.breakdown || null,
      updatedScoreDetails: newRank?.scoreDetails || null,
      pdfUrl: `/api/v1/resumes/${tailoredResumeId}/file`,
      downloadUrl: `/api/v1/resumes/${tailoredResumeId}/download`,
      appliedSuggestion: {
        suggestionId: suggestionId || 'sug-applied',
        acceptedText,
        verifiedSkillsUsed: guard.verifiedSkillsUsed,
      },
    });
  } catch (err: any) {
    console.error('[tailorController] applySuggestionHandler error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to apply suggestion' });
  }
}

/**
 * GET /api/v1/resumes/:resumeId/tailor/:jobId
 * Fetch existing tailored resume and analysis for this user & job.
 */
export async function getTailoredResumeHandler(req: Request, res: Response) {
  const userId = String((req as any).user?.id);
  const { resumeId, jobId } = req.params;

  if (!isUuid(resumeId) || !isUuid(jobId)) {
    return res.status(400).json({ success: false, message: 'Invalid resumeId or jobId: must be a valid UUID' });
  }

  try {
    const rRes = await pool.query(
      `SELECT * FROM resumes 
       WHERE user_id=$1 AND job_id=$2 AND parent_resume_id=(
         SELECT COALESCE(parent_resume_id, id) FROM resumes WHERE id=$3 AND user_id=$1
       )
       ORDER BY created_at DESC LIMIT 1`,
      [userId, jobId, resumeId]
    );

    const tailoredRow = rRes.rows[0];
    if (!tailoredRow) {
      return res.json({ success: true, tailoredResume: null });
    }

    const aRes = await pool.query(
      `SELECT * FROM analyses 
       WHERE resume_id=$1 
       ORDER BY created_at DESC LIMIT 1`,
      [tailoredRow.id]
    );
    const analysisRow = aRes.rows[0];

    return res.json({
      success: true,
      tailoredResume: {
        id: tailoredRow.id,
        filename: tailoredRow.original_filename,
        storagePath: tailoredRow.storage_object_path,
        createdAt: tailoredRow.created_at,
        atsScore: analysisRow?.readiness_score != null ? Number(analysisRow.readiness_score) : null,
        semanticScore: analysisRow?.jd_match_score != null ? Number(analysisRow.jd_match_score) : null,
        pdfUrl: `/api/v1/resumes/${tailoredRow.id}/file`,
        downloadUrl: `/api/v1/resumes/${tailoredRow.id}/download`,
      },
    });
  } catch (err: any) {
    console.error('[tailorController] getTailoredResumeHandler error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
}
