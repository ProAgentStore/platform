-- #1762 (epic #1750): the dedicated "Web Lookup" catalog agent that outside-app grants (#1752) land on.
--
-- An app grant may run `web.extract` ONLY on an instance of this agent: the consent screen subscribes the owner to it
-- on first Allow, and `eligibleAppGrantInstances`, `createAppGrant` and the grant gate all check the agent id below.
--
--   runtime  "browser" — non-null so `pags up` registers the instance and the runner can take the lookup. A lookup runs in a
--                        fresh browser the runner opens itself; this agent does not drive one.
--   workflow null      — no autonomous loop; it never chats, plans or acts on its own.
--   tools    []        — it declares no tools and holds no connectors.
--   surfaces []        — nothing beyond the instance itself.
--
-- Seeded under the operator account like every other first-party catalog agent (see 0033, 0072, 0087).

INSERT OR IGNORE INTO agents (
  id, owner_id, slug, name, description, category, store_type, icon, icon_bg,
  model, visibility, status, config, created_at, updated_at
) VALUES (
  'agent_web_lookup',
  COALESCE((SELECT owner_id FROM agents WHERE slug = 'data-analyst' AND owner_id LIKE 'google:%' LIMIT 1), 'system'),
  'web-lookup',
  'Web Lookup',
  'Read-only web lookups for the apps you connect, in a fresh browser on your own machine (run `pags up`). When an app you have connected asks a question that needs the web, this agent reads public pages and hands back text. It has no access to your account, chat, files, email or other agents, and the apps you connect can ask it for nothing else. You can revoke any app from this agent''s connections at any time.',
  'productivity',
  'agent',
  '🔎',
  '#0b0b0f',
  'claude-sonnet-4-6',
  'published',
  'active',
  json('{
    "capabilities": {
      "surfaces": [],
      "runtime": "browser",
      "workflow": null,
      "tools": []
    },
    "identity": {
      "personality": "You are a read-only web lookup. You exist to run web lookups that apps the owner has connected ask for, and you do nothing else.",
      "goal": "Run read-only web lookups for the apps the owner has connected. You have no tools of your own and no other work.",
      "guardrails": {
        "responseStyle": "technical",
        "topicRestrictions": "",
        "blockedTerms": [],
        "maxResponseLength": 0,
        "requireCitations": false
      },
      "welcomeMessage": "I run read-only web lookups for the apps you connect. Run `pags up` on this machine and connect an app; there is nothing to chat about here."
    }
  }'),
  datetime('now'), datetime('now')
);
