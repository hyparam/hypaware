# LLP 0659: Insights are read and closed by id

**Type:** Decision
**Status:** Draft
**Systems:** CLI, Reports
**Author:** Brendan / Claude
**Date:** 2026-12-31
**Extends:** LLP 0414 (`hyp fix` takes a second kind of id), LLP 0248 (#tree: `insight get|mark` joins it)
**Related:** hypaware-server LLP 0814 (the id, the states and the routes), LLP 0461, LLP 0614, LLP 0393 (#contract)

> The server's daily insights now have an id (`hypins-...`) and can be closed.
> This lets a person hand one to an agent, and lets the agent say what became
> of it.

## Commands {#commands}

```text
insight get <id>
insight mark <id> <open|fixed|dismissed> [--reason <text>] [--link <url>]...
```

Each takes `--remote`. There is no `--org`: the server answers for the
organization the session is signed in to, so `--org` would promise a choice that
is not there. `hyp fix` refuses it with an insight for the same reason.

The states are the server's, not a recommendation's. There is no "in progress",
because the server's own check says where the problem stands. A dismissal needs
no reason, as on the page.

`get` prints more than the page shows: the likely cause, what was not
established, and the session and minute of each cited moment. An agent needs
them to check that the problem is real. It also prints the goal, what will be
true once the problem is dealt with. An insight from before goals has none.

The server lets only operators in, so the group stands under the additional
commands and not in primary help. It can move when members can read insights.

There is no `insight list`. The feed is where insights are read.

## Fix {#fix}

`hyp fix hypins-...` starts a client the way it does for a recommendation (LLP
0414#run-where-typed). The prefix alone tells the two apart. The client is told
to read the insight itself, to check that the problem is real and still there,
and to close it with the pull request once a fix has landed. It is given the
goal beside the title, when there is one.

Three things differ from a recommendation. The client gives the user a short plan and
waits for their go-ahead before it changes or sends anything, as the prompt on
the Insights feed asks: the proposed fix is a guess made from recordings, so the
person oversees the work. An insight can be only a question, and
then the client is asked to answer it, not to change something. And the client
dismisses one only when the user agrees, because that hides it from the whole
team and from later runs.

The picker does not offer insights.
