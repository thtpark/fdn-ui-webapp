import React, { useEffect } from "react";
import { ArrowUpRight } from "lucide-react";
import { entityReferenceToQuery, type EntityReference } from "@shared/entityReference";
import { asNumber, asObject, asString } from "@shared/types";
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
  }, [reference.id, reference.kind, loadResource]);

  const loadedObj = asObject(state.value);
  const loadedPub = asObject(loadedObj?.publication);
  const pageTitle =
    asString(loadedPub?.title) ??
    asString(loadedObj?.title) ??
    resolveEntityLabel(reference.id);

  return (
    <div className="scroll-page">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <h1>{pageTitle}</h1>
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
              const nestedPub = asObject(obj?.publication);
              const summary =
                asString(obj?.summary) ??
                asString(obj?.body) ??
                asString(obj?.content) ??
                asString(nestedPub?.body);
              const recordState = asString(obj?.state) ?? asString(obj?.status);
              const pubKind =
                reference.kind === "publicationVersion" || reference.kind === "publication"
                  ? asString(nestedPub?.kind) ?? asString(obj?.kind)
                  : undefined;
              const pubRevision =
                reference.kind === "publicationVersion" || reference.kind === "publication"
                  ? asNumber(nestedPub?.revision) ?? asNumber(obj?.revision)
                  : undefined;
              const timestamp =
                asNumber(obj?.created_at) ??
                asNumber(nestedPub?.updated_at) ??
                asNumber(nestedPub?.created_at);
              const senderId = asString(obj?.sender_id);
              const roomId = asString(obj?.room_id);
              const publicationId =
                reference.kind === "publicationVersion"
                  ? asString(obj?.publication_id) ?? asString(nestedPub?.id)
                  : undefined;

              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div className="row wrap">
                    {recordState && <StateBadge text={recordState} />}
                    {pubKind && <StateBadge text={pubKind} />}
                    {pubRevision !== undefined && (
                      <span className="badge badge-neutral">Rev {pubRevision}</span>
                    )}
                    {senderId && (
                      <span className="small muted">
                        From <strong>{resolveEntityLabel(senderId)}</strong>
                      </span>
                    )}
                    {timestamp !== undefined && (
                      <EntityTimestamp seconds={timestamp} label="Created" />
                    )}
                  </div>
                  {(roomId || publicationId) && (
                    <div className="row wrap small">
                      {roomId && (
                        <span className="row" style={{ gap: 6 }}>
                          <span className="muted">Room:</span>
                          <EntityLinkButton reference={{ kind: "room", id: roomId }} />
                        </span>
                      )}
                      {publicationId && (
                        <span className="row" style={{ gap: 6 }}>
                          <span className="muted">Publication:</span>
                          <EntityLinkButton
                            reference={{ kind: "publication", id: publicationId }}
                            label={asString(nestedPub?.title)}
                          />
                        </span>
                      )}
                    </div>
                  )}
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
