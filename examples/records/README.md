# records

Built with [Fellow Framework](https://fellow.run).

```bash
bun install
cp .env.example .env        # set DATABASE_URL and FELLOW_SECRET
bun fellow doctor           # verify the environment
bun fellow migrate          # apply migrations
bun fellow dev              # start the dev server
bun fellow check --tests    # architecture rules, types and tests
```

Create your first module:

```bash
bun fellow make:module tasks
bun fellow make:resource tasks.task --fields title:string,done:bool
bun fellow migrate
```
