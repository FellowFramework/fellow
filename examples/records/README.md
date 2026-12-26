# records

Built with [Fellow Framework](https://fellow.run).

```bash
bun install
cp .env.example .env
docker compose up -d --wait  # PostgreSQL 19 on this computer; to use yours, see .env
bun fellow doctor            # says what is missing
bun fellow migrate           # creates the tables
bun fellow tenant:create city-x --name "City X"
bun modules/accounts/seed.ts ana@city-x.test city-x records.clerk # who signs in, at /login: shows the password once
bun fellow check --tests     # architecture rules, types and tests
bun fellow dev               # http://localhost:3000
```

Create your first module:

```bash
bun fellow make:module tasks
bun fellow make:resource tasks.task --fields title:string,done:bool
bun fellow migrate
```
