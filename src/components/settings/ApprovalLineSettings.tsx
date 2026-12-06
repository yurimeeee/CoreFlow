"use client";

import * as React from "react";
import { Loader2, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { GwCard } from "@/components/app/primitives";
import { FORM_TEMPLATES } from "@/lib/groupware/data";
import { useOrgPeople, useWorkspace } from "@/lib/groupware/hooks";
import { pill } from "@/lib/groupware/ui";
import {
  MAX_LINE_STEPS,
  STEP_LABEL,
  sanitizeLines,
  type ApprovalLineStep,
  type ApprovalLines,
} from "@/lib/approvalLine";

const sameStep = (a: ApprovalLineStep, b: ApprovalLineStep) =>
  a.type === b.type && (a.type !== "user" || a.uid === (b as { uid: string }).uid);

/**
 * 양식별 기본 결재선 (관리자) — 기안 화면에서 양식을 고르면 이 단계가
 * 기안자 기준으로 풀려 결재선에 미리 채워집니다. 저장은 감사 로그에 남습니다.
 */
export function ApprovalLineSettings() {
  const { data: workspace, loading, save } = useWorkspace();
  const { people, nameOf } = useOrgPeople();
  const saved = React.useMemo(() => sanitizeLines(workspace.approvalLines), [workspace.approvalLines]);
  const [edits, setEdits] = React.useState<ApprovalLines | null>(null);
  const [saving, setSaving] = React.useState(false);
  const lines = edits ?? saved;
  const dirty = edits !== null && JSON.stringify(edits) !== JSON.stringify(saved);

  const candidates = people.filter((p) => !p.placeholder);

  const setSteps = (form: string, steps: ApprovalLineStep[]) => {
    const next = { ...lines };
    if (steps.length) next[form] = steps;
    else delete next[form];
    setEdits(next);
  };

  const add = (form: string, value: string) => {
    if (!value) return;
    const step: ApprovalLineStep =
      value === "manager" || value === "manager2" ? { type: value } : { type: "user", uid: value.slice(5) };
    const cur = lines[form] ?? [];
    if (cur.length >= MAX_LINE_STEPS || cur.some((s) => sameStep(s, step))) return;
    setSteps(form, [...cur, step]);
  };

  const submit = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      await save({ approvalLines: sanitizeLines(edits) });
      setEdits(null);
      toast.success("기본 결재선을 저장했습니다.");
    } catch {
      toast.error("저장하지 못했습니다.");
    } finally {
      setSaving(false);
    }
  };

  const label = (s: ApprovalLineStep) => (s.type === "user" ? nameOf(s.uid) : STEP_LABEL[s.type]);

  return (
    <GwCard className="p-5">
      <div className="flex items-start gap-3">
        <div className="flex-1">
          <h3 className="text-[14.5px] font-semibold tracking-[-0.015em]">기본 결재선</h3>
          <p className="mt-1 text-[12.5px] text-muted-foreground">
            양식마다 결재 단계를 정해 두면 기안할 때 결재선이 미리 채워집니다. 기안자는 상신 전에 고칠 수 있고,
            &lsquo;직속 상사&rsquo;는 기안자의 상사(조직도)로 바뀝니다. 기안자 본인은 건너뜁니다.
          </p>
        </div>
        <button
          onClick={submit}
          disabled={!dirty || saving || loading}
          className="flex h-9 shrink-0 items-center gap-1.5 rounded-[9px] bg-primary px-3.5 text-[12.5px] font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
        >
          {saving && <Loader2 className="size-3.5 animate-spin" />}
          {saving ? "저장하는 중…" : "저장"}
        </button>
      </div>

      <div className="mt-4 flex flex-col">
        {FORM_TEMPLATES.map((f) => {
          const steps = lines[f.name] ?? [];
          return (
            <div
              key={f.name}
              className="flex flex-wrap items-center gap-2 border-t border-[#f1f5f9] py-3 text-[12.5px]"
            >
              <span className="w-[130px] shrink-0 font-semibold">{f.name}</span>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                {steps.length === 0 && <span className="text-muted-foreground">기안자가 직접 지정</span>}
                {steps.map((s, i) => (
                  <span
                    key={i}
                    className="flex items-center gap-1.5 rounded-[9px] border border-border bg-card px-2 py-1 text-[11.5px] font-medium"
                  >
                    <span style={pill("#eef2ff", "#4338ca")}>결재 {i + 1}</span>
                    {label(s)}
                    <button
                      type="button"
                      aria-label={`${label(s)} 빼기`}
                      onClick={() => setSteps(f.name, steps.filter((_, j) => j !== i))}
                      className="flex size-4 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary"
                    >
                      <X className="size-2.5" />
                    </button>
                  </span>
                ))}
                {steps.length < MAX_LINE_STEPS && (
                  <label className="relative flex items-center">
                    <Plus className="pointer-events-none absolute left-2 size-3 text-muted-foreground" />
                    <select
                      value=""
                      onChange={(e) => add(f.name, e.target.value)}
                      className="h-7.5 rounded-[8px] border border-dashed border-border bg-card pl-6 pr-2 text-[11.5px] text-secondary-foreground hover:bg-secondary"
                    >
                      <option value="">단계 추가</option>
                      <option value="manager">직속 상사</option>
                      <option value="manager2">상사의 상사</option>
                      <optgroup label="구성원">
                        {candidates.map((p) => (
                          <option key={p.id} value={`user:${p.id}`}>
                            {p.name} · {p.role} ({p.dept})
                          </option>
                        ))}
                      </optgroup>
                    </select>
                  </label>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </GwCard>
  );
}
