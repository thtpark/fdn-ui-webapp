import React, { useEffect } from "react";
import { ArrowUpRight } from "lucide-react";
import { entityReferenceToQuery, type EntityReference } from "@shared/entityReference";
import { asObject, asString } from "@shared/types";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, JSONInspector, ResourceContent, StateBadge } from "./Common";

export const EntityLinkButton: React.FC<{
  reference: EntityReference;
  label?: string;
}> = ({ reference, label }) => {
  const { resolveEntityLabel, openEntityReference } = useApp();
  const display = label ?? resolveEntityLabel(reference.id);
  return (
    <button
      type="button"
      className="entity-link"
      title={`Open ${reference.kind}: ${reference.id}`}
      onClick={(e) => {
        e.stopPropagation();
        openEntityReference(reference);
      }}
    >
      {display}
      <ArrowUpRight size={11} />
    </button>
  );
};

export const EntityRecordPage: React.FC<{ reference: EntityReference }> = ({ reference }) => {
  const { getResource, loadResource, resolveEntityLabel } = useApp();
  const query = entityReferenceToQuery(reference);
  const state = getResource(query);

  useEffect(() => {
    void loadResource(query);
  }, [reference.id, reference.kind]);

  return (
    <div className="scroll-page">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <h1>{resolveEntityLabel(reference.id)}</h1>
            <div className="page-subtitle mono">
              {reference.kind} · {reference.id}
            </div>
          </div>
          <button type="button" className="btn" onClick={() => void loadResource(query)}>
            Refresh
          </button>
        </div>

        <div className="card">
          <ResourceContent state={state}>
            {(value) => {
              const obj = asObject(value);
              const summary = asString(obj?.summary) ?? asString(obj?.body) ?? asString(obj?.content);
              const recordState = asString(obj?.state) ?? asString(obj?.status);
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div className="row wrap">
                    {recordState && <StateBadge text={recordState} />}
                    {typeof obj?.created_at === "number" && (
                      <EntityTimestamp seconds={obj.created_at} label="Created" />
                    )}
                  </div>
                  {summary && <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{summary}</p>}
                  <JSONInspector value={value} title="Record details" defaultOpen />
                </div>
              );
            }}
          </ResourceContent>
        </div>
      </div>
    </div>
  );
};
