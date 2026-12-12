import { verifyReviewSession } from "./_auth.js";

export async function onRequestGet({ request, env }) {
  const headers = { "Cache-Control": "no-store" };
  if (!(await verifyReviewSession(request, env.REVIEW_PASSWORD))) {
    return Response.json({ error: "Review sign-in required." }, { status: 401, headers });
  }

  const requestedId = new URL(request.url).searchParams.get("submissionId");
  const checkingSubmission = requestedId !== null;
  const submissionId = checkingSubmission ? Number(requestedId) : null;
  if (checkingSubmission && (!Number.isSafeInteger(submissionId) || submissionId < 1)) {
    return Response.json({ error: "Choose a valid submission." }, { status: 400, headers });
  }

  const db = env.PUNS_DB;
  if (checkingSubmission) {
    const pending = await db.prepare(
      "SELECT submission_id FROM submissions WHERE submission_id = ? AND status = 'pending'",
    ).bind(submissionId).first();
    if (!pending) {
      return Response.json({ error: "That submission is no longer pending review." }, { status: 409, headers });
    }
  }

  // Use each three-character sequence once. The score is twice the shared
  // trigram count divided by the total number of trigrams in both texts.
  const pairCondition = checkingSubmission
    ? "a.pun_id IS NULL AND b.pun_id IS NOT NULL"
    : "a.pun_id < b.pun_id";
  const similarityCondition = checkingSubmission ? "s.similarity >= 0.35" : "s.similarity > 0.5";
  const { results } = await db.prepare(
    `WITH RECURSIVE
    candidates AS (
      SELECT s.submission_id, p.pun_id, s.pun_text
      FROM puns AS p JOIN submissions AS s USING (submission_id)
      WHERE p.is_active = 1
      UNION ALL
      SELECT submission_id, NULL, pun_text
      FROM submissions WHERE submission_id = ? AND status = 'pending'
    ),
    normalized AS (
      SELECT *, lower(trim(replace(pun_text, '’', ''''))) AS txt
      FROM candidates
    ),
    slices(submission_id, pun_id, txt, pos) AS (
      SELECT submission_id, pun_id, txt, 1 FROM normalized WHERE txt <> ''
      UNION ALL
      SELECT submission_id, pun_id, txt, pos + 1
      FROM slices WHERE pos + 3 <= length(txt)
    ),
    trigrams AS MATERIALIZED (
      SELECT DISTINCT submission_id, pun_id, substr(txt, pos, 3) AS gram FROM slices
    ),
    totals AS (
      SELECT submission_id, count(*) AS n FROM trigrams GROUP BY submission_id
    ),
    overlap AS (
      SELECT a.submission_id AS id1, b.submission_id AS id2, count(*) AS shared
      FROM trigrams AS a JOIN trigrams AS b ON a.gram = b.gram AND ${pairCondition}
      GROUP BY a.submission_id, b.submission_id
    ),
    scored AS (
      SELECT o.id1, o.id2, 2.0 * o.shared / (a.n + b.n) AS similarity
      FROM overlap AS o
      JOIN totals AS a ON a.submission_id = o.id1
      JOIN totals AS b ON b.submission_id = o.id2
    )
    SELECT a.pun_id AS pun_id_1, b.pun_id AS pun_id_2,
           a.pun_text AS pun_1, b.pun_text AS pun_2,
           a.txt = b.txt AS exact_match, s.similarity
    FROM scored AS s
    JOIN normalized AS a ON a.submission_id = s.id1
    JOIN normalized AS b ON b.submission_id = s.id2
    WHERE ${similarityCondition}
    ORDER BY exact_match DESC, s.similarity DESC, a.submission_id, b.submission_id
    LIMIT ?`,
  ).bind(submissionId, checkingSubmission ? 5 : 25).all();

  return Response.json({ matches: results }, { headers });
}

export async function onRequestPatch({ request, env }) {
  if (!(await verifyReviewSession(request, env.REVIEW_PASSWORD))) {
    return Response.json({ error: "Review sign-in required." }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const punId = body?.punId;
  const reviewerNote = body?.reviewerNote ?? "";
  if (!Number.isSafeInteger(punId) || punId < 1 ||
      typeof reviewerNote !== "string" || reviewerNote.trim().length > 500) {
    return Response.json({ error: "Choose a valid pun and use up to 500 characters for the note." }, { status: 400 });
  }

  const db = env.PUNS_DB;
  const [submission, pun] = await db.batch([
    db.prepare(
      `UPDATE submissions
       SET status = 'declined', reviewed_on = CURRENT_TIMESTAMP, reviewer_note = ?
       WHERE submission_id = (SELECT submission_id FROM puns WHERE pun_id = ? AND is_active = 1)`,
    ).bind(reviewerNote.trim() || null, punId),
    db.prepare(
      "UPDATE puns SET is_active = 0 WHERE pun_id = ? AND is_active = 1",
    ).bind(punId),
  ]);

  if (!submission.meta.changes || !pun.meta.changes) {
    return Response.json({ error: "That pun is no longer active. Run the scan again to refresh the results." }, { status: 409 });
  }
  return Response.json({ message: `Pun #${punId} retired.` });
}
