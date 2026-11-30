CREATE SCHEMA IF NOT EXISTS studio_agent_control;
CREATE TABLE IF NOT EXISTS studio_agent_control.config (
    agent text NOT NULL,
    version integer NOT NULL,
    settings jsonb NOT NULL,
    actor text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (agent, version)
);
CREATE TABLE IF NOT EXISTS studio_agent_control.schedule (
    agent text PRIMARY KEY,
    next_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS studio_agent_control.run (
    id uuid PRIMARY KEY,
    workflow uuid NOT NULL,
    agent text NOT NULL,
    version integer NOT NULL,
    inputs jsonb NOT NULL,
    parents uuid[] NOT NULL,
    actor text NOT NULL,
    status text NOT NULL DEFAULT 'queued',
    reason text NOT NULL DEFAULT '',
    attempt integer NOT NULL DEFAULT 0,
    history jsonb NOT NULL DEFAULT '[]',
    ready_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    finished_at timestamptz,
    result jsonb,
    cache_key text,
    sample_key text,
    cache_source uuid,
    FOREIGN KEY (agent, version) REFERENCES studio_agent_control.config(agent, version)
);
CREATE INDEX IF NOT EXISTS studio_agent_ready ON studio_agent_control.run(status, ready_at);
CREATE INDEX IF NOT EXISTS studio_agent_workflow ON studio_agent_control.run(workflow);
CREATE INDEX IF NOT EXISTS studio_agent_history ON studio_agent_control.run(created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS studio_agent_role_history ON studio_agent_control.run(agent,created_at DESC,id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS studio_agent_success ON studio_agent_control.run(cache_key) WHERE status='succeeded';
CREATE INDEX IF NOT EXISTS studio_agent_sample ON studio_agent_control.run(agent, sample_key, version) WHERE status='succeeded';
ALTER TABLE studio_agent_control.run ADD COLUMN IF NOT EXISTS retry_workflow uuid;
CREATE TABLE IF NOT EXISTS studio_agent_control.paid_intent (
    cache_key text PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES studio_agent_control.run(id),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS studio_agent_control.paid_budget (
    run_id uuid PRIMARY KEY REFERENCES studio_agent_control.run(id),
    agent text NOT NULL,
    day date NOT NULL,
    reserved bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS studio_agent_paid_day ON studio_agent_control.paid_budget(agent,day);
CREATE TABLE IF NOT EXISTS studio_agent_control.request_receipt (
    actor text NOT NULL,
    request_id text NOT NULL,
    fingerprint text NOT NULL,
    response jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (actor,request_id)
);
