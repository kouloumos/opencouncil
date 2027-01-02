# Database access

One file says who may use which database: [`scripts/db-access/access.yml`](../../scripts/db-access/access.yml). One command makes the database server match it. The file holds no password.

## The model

- Each database has an **owner**. The owner is a role that owns every table, and nobody signs in as it.
- Each app that connects has a **login**. A login is a pair on the server, `<name>_a` and `<name>_b`. Both act as the owner, so a table that one of them makes belongs to the owner too. A login reaches its own database only.
- One login of the pair is in use. The other one is locked. A rotation moves the app to the other login with a new password.
- A **reader**, such as `notis_reader`, may connect and nothing more. The migrations grant it the views that it reads.

```mermaid
sequenceDiagram
    participant R as rotate
    participant S as Database server
    participant A as App
    Note over A,S: The app runs with login a
    R->>S: Open login b with a new password
    R->>S: Wait until the pool accepts b
    R->>A: Write the encrypted settings, wait for the deployment
    Note over A,S: The app runs with login b
    R->>S: Lock login a, end its connections
```

[ldap2pg](https://ldap2pg.readthedocs.io) compares the roles and their rights with the file. The command adds what ldap2pg does not do: the owner of each table, rights that somebody gave by hand, passwords, and locks.

## Use it

Run the commands in `nix develop`. `DB_ADMIN_URL` is the direct connection of a role that can create roles. Do not put it in `.env`: the command does not read `.env`.

| Command | What it does |
|---|---|
| `npm run db-access -- status` | Shows every login of the server, its open connections, and each difference from the file. It changes nothing. |
| `npm run db-access -- apply` | Shows the differences, asks, and makes the server match the file. |
| `npm run db-access -- rotate <login>` | Gives a login a new password without an interruption. The first password is made in the same way. |
| `npm run db-access -- lock <login>` | Refuses a login and ends its connections, at once. |
| `npm run db-access -- unlock <login>` | Takes a lock back. The login has the password that it had. |

### Add a database

1. Create the empty database on the server.
2. Add an entry to `access.yml`: an owner, and a login for each app or person. List `postgis` under `extensions` for a database of OpenCouncil, because only the admin can install it.
3. Run `apply`.
4. Run `rotate <login> --save <file>` for a person. The file gets the connection, and only you can read it. `npm run seed -- setup --trust-host <host>` then fills the database with the seed data.

### Rotate the password of an app

Run `rotate <login>`. It needs `doctl` with the right to update the app. `--doctl-context` names the doctl account. The command writes the new connection into the settings of the app, encrypted, and App Platform deploys the app again. The old login works until the new deployment is live.

When a step fails, the old login still works. Fix the cause, then run the command again.

### When a password leaked

- **The app can wait for one deployment:** run `rotate <login>`. It locks the old login at the end.
- **The app cannot wait:** run `lock <login>`, then `rotate <login>`. The app has no database between the two commands.

Afterwards, run `status`. It lists the logins that the file does not name, too.

A new password alone does not end the connections that are open. A connection pool also remembers an old password for about a minute. `lock` and `rotate` refuse the login itself and end its connections, so both are safe behind a pool.
