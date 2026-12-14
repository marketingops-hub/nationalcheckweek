import { NextRequest, NextResponse } from "next/server";
import { adminClient } from "@/lib/adminClient";
import { requireStaff } from "@/lib/auth";
import { aiService } from "@/lib/ai/ai-service";
import * as rateLimit from "@/lib/rateLimit";

// Each field is one paid model call carrying the source document, so cap
// how often one person can run this and how much text each call sends.
const limiter = rateLimit.create("issues-bulk-rewrite", { limit: 20, windowSeconds: 600 });
const MAX_SOURCE_CHARS = 60_000;

const FIELD_PROMPTS: Record<string, string> = {
  short_desc:      "Write a compelling 2-3 sentence short description for this wellbeing issue. Focus on the real-world impact on Australian school students. Be factual and evidence-informed.",
  definition:      "Write a precise, accurate definition of this wellbeing issue as it applies to Australian school students. Include key dimensions and how it manifests in school settings. 2-4 sentences.",
  australian_data: "Summarise the key Australian data and research on this issue. Reference real data sources where mentioned. Be specific with any statistics. 3-5 sentences.",
  mechanisms:      "Explain the mechanisms by which this issue affects student learning and wellbeing in Australian schools. Focus on the causal pathways — how does it actually impair learning? 3-5 sentences.",
};

export const POST = requireStaff(async (req: NextRequest) => {
  const blocked = limiter.check(req);
  if (blocked) return blocked;

  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });

  const { id, fields: rawFields, tone, vault_document_id } = body as {
    id: string;
    fields: string[];
    tone: string;
    vault_document_id?: string;
  };

  // One call per distinct field; there are only four fields.
  const fields = Array.isArray(rawFields)
    ? [...new Set(rawFields.filter((f): f is string => typeof f === "string"))]
    : [];
  if (!id || !fields.length) {
    return NextResponse.json({ error: "id and fields are required" }, { status: 400 });
  }

  const VALID_TONES = ['professional', 'accessible', 'urgent', 'academic'] as const;
  if (tone && !VALID_TONES.includes(tone as typeof VALID_TONES[number])) {
    return NextResponse.json(
      { error: `tone must be one of: ${VALID_TONES.join(', ')}` },
      { status: 400 }
    );
  }

  const unknownFields = fields.filter((f: string) => !FIELD_PROMPTS[f]);
  if (unknownFields.length > 0) {
    return NextResponse.json(
      { error: `Unknown fields: ${unknownFields.join(', ')}. Allowed: ${Object.keys(FIELD_PROMPTS).join(', ')}` },
      { status: 400 }
    );
  }

  const sb = adminClient();

  // Fetch current issue
  const { data: issue, error: fetchErr } = await sb
    .from("issues")
    .select("id, title, slug, severity, anchor_stat, short_desc, definition, australian_data, mechanisms")
    .eq("id", id)
    .single();

  if (fetchErr || !issue) {
    return NextResponse.json({ error: fetchErr?.message ?? "Issue not found" }, { status: 404 });
  }

  // Fetch vault document chunks if a source document was selected
  let vaultDocTitle = "";
  let vaultDocText  = "";
  if (vault_document_id) {
    const { data: doc } = await sb.from("vault_documents").select("title, status").eq("id", vault_document_id).single();
    if (doc?.status === "ready") {
      const { data: chunks } = await sb.from("vault_chunks").select("chunk_index, content").eq("document_id", vault_document_id).order("chunk_index");
      vaultDocTitle = doc.title ?? "";
      vaultDocText  = (chunks ?? []).map((c: { content: string }) => c.content).join("\n\n").slice(0, MAX_SOURCE_CHARS);
    }
  }

  const toneInstructions: Record<string, string> = {
    professional: "Write in a professional, authoritative tone suitable for a policy and education audience.",
    accessible:   "Write in plain, accessible language suitable for a general public audience including parents and teachers.",
    urgent:       "Write in an urgent, compelling tone that conveys the seriousness of this issue.",
    academic:     "Write in an academic, evidence-based tone with precise language.",
  };

  const updates: Record<string, string> = {};

  for (const field of fields) {
    const fieldPrompt = FIELD_PROMPTS[field];
    if (!fieldPrompt) continue;

    const currentValue = (issue as Record<string, unknown>)[field] as string ?? "";

    const systemPrompt = `You are an expert in Australian school student wellbeing and mental health.
${toneInstructions[tone] ?? toneInstructions.professional}
You are rewriting content for the website "National Check-in Week", which advocates for data-led wellbeing in Australian schools.
${vaultDocText ? `CITATION RULE: Whenever you use a specific statistic, figure, percentage, or factual claim drawn from the source document, you MUST append an inline citation "(Source: ${vaultDocTitle})" immediately after that sentence.` : ""}
Output ONLY the rewritten text with no preamble, labels, or explanation.`;

    const userPrompt = `Issue: ${issue.title} (severity: ${issue.severity})
Anchor stat: ${issue.anchor_stat}
${vaultDocText ? `\nSOURCE DOCUMENT: "${vaultDocTitle}"\n${vaultDocText}\n` : ""}
Task: ${fieldPrompt}

Current text (use as context, improve upon it):
${currentValue}`;

    try {
      const result = await aiService.generateContent({
        systemPrompt,
        userPrompt,
        model: "gpt-4o-mini",
        temperature: 0.7,
        maxTokens: 400,
      });
      
      const rewritten = result.content.trim();
      if (rewritten) {
        updates[field] = rewritten;
        
        // Log which provider was used
        console.log(`[Issue Rewrite] ${field} generated by ${result.provider}${result.fallbackUsed ? ' (fallback)' : ''}`);
      }
    } catch (err) {
      console.error(`[Issue Rewrite] Failed to generate ${field}:`, err);
      // skip this field on API error; other fields still saved
    }
  }

  if (!Object.keys(updates).length) {
    return NextResponse.json({ error: "No fields were rewritten" }, { status: 500 });
  }

  // Save back to DB
  const { error: updateErr } = await sb
    .from("issues")
    .update({ ...updates, updated_at: new Date().toISOString() })
    .eq("id", id);

  if (updateErr) return NextResponse.json({ error: updateErr.message }, { status: 500 });

  return NextResponse.json({ ok: true, updated: Object.keys(updates) });
});
