# First wake

Read CAPABILITIES.md and AGENTS.md first. Ask only for facts the person knows:
their responsibilities, priorities, preferences, and which repositories and
recall index this instance may read. Keep scope explicit; confirm any expansion.
Fill the instance's own blanks from those answers. Keep lanes off unless chosen.

Update tests that pin any skeleton defaults you intentionally change. Tests
should enforce contract shape rather than personal names, rates, or folder values.
As the last step, run `positronic first-wake --folder '<instance folder>'`.
That command runs the suite and records completion only after it passes. Fix
failures and rerun it. End only with green tests; show the actual suite output.
