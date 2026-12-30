# Bringing an existing project

A new app normally starts with its template's starter code. If you already have a project, create the app empty instead. Your first push then brings the project, with its whole git history.

This isn't a one-click import. An app runs on one of the [templates](./templates/web-pocketbase), and your project has to fit it. Some projects need two small changes for that, others need a new data layer. Your coding agent does the work, and App Toolchest tells it what the template expects.

## Does your project fit?

| Your project | Template |
| --- | --- |
| A frontend that stores nothing on a server | [`static`](./templates/static) |
| A frontend whose accounts and data can move to PocketBase | [`web-pocketbase`](./templates/web-pocketbase) |
| A frontend with a Node.js server, and data that fits in SQLite and files | [`node-sqlite`](./templates/node-sqlite) |

All three need Vite, npm and a build that produces a static site in `dist/`. Server-side rendering, servers in other languages, and separate databases such as PostgreSQL don't run here.

## With your coding agent

Open the project in your [connected harness](./connect-harness) and ask for it:

> Bring this project to App Toolchest as "my-app".

The connection needs permission to create apps. The agent then:

1. picks a template with `templates_list`, and creates the app with `apps_create` and `empty: true`;
2. reads `template_guide`, a checklist for your kind of project plus the template's own manual;
3. changes the project and commits;
4. gets a git remote from `app_connect` and pushes;
5. checks the preview, and promotes it when you're happy with it.

## By hand

1. On the start page, pick a name and a template, and tick **Start empty, for an existing project**.
2. Work through the template's checklist: [web-pocketbase](https://github.com/tmac1973/app-toolchest/blob/main/templates/web-pocketbase/ADAPT.md), [static](https://github.com/tmac1973/app-toolchest/blob/main/templates/static/ADAPT.md) or [node-sqlite](https://github.com/tmac1973/app-toolchest/blob/main/templates/node-sqlite/ADAPT.md).
3. On the app's page, create a personal token under **Git**. The page shows the address to add as a remote.
4. In your project, run:

```bash
git remote add toolchest http://toolchest:<token>@localhost:8080/git/my-app.git
git push toolchest HEAD:main
```

In [network mode](./lan-access) the address is different, and git may have to trust the server's certificate. The app's page shows the command that does both.

::: warning Check the history for secrets
The push sends every commit of the branch, including files you deleted long ago. If a password or key was ever committed, replace it, and clean the history before you push.
:::

## What happens on the first push

The first push to `main` may have any history. After that the usual rule applies: force pushes to `main` are refused.

Before anything is installed, the container checks that the required files and scripts are there. If some are missing, the push still arrives, but the sync fails with a message that lists all of them:

```text
the repository does not fit this app's template: package-lock.json is missing;
package.json has no "dev" script.
```

After the install, the preview has 30 seconds to answer on its port. If it doesn't, the message shows the `server` block that `vite.config.ts` needs. In both cases, push another commit with the fix.

Until the first push there is nothing to show: the preview address gives an error and the live address says `Not promoted yet`. An empty app can wait like that for as long as you want.

## What doesn't come along

- **Data.** Only code is pushed. What live needs from the start can go into a migration.
- **Accounts.** Password hashes can't be moved to PocketBase, so people have to set a new password.
- **Environment variables.** Apps have no place to set them.
- **Submodules and Git LFS files.** Put the files into the repository itself.
