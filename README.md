# Claude Code mods

[English](#en) | [Español](#es)

<a id="en"></a>

## English

Four mods I use every day to work with Claude Code. They are part of the workspace I built around [Personal OS](https://github.com/pereztierradaniel-code/personal-os).

| Mod | What it does | Tests |
|---|---|---|
| **guardian** | Blocks commands that would read or show API keys, hides keys in the output and asks before anything destructive, explaining it in plain language | 33 |
| **enrutador-modelos** (model router) | Sends each subagent to the cheapest model that can do the job. It never picks a more expensive one | 15 |
| **panel-agentes** (agent panel) | A panel next to the chat with each agent's status, model, cost and last tool | 8 |
| **plan-construye** (plan and build) | One model plans, I approve, another one builds and the first one reviews, for up to 3 rounds | 5 |

Install them from Claude Code:

```
/plugin marketplace add pereztierradaniel-code/claude-code-mods
/plugin install guardian@mis-mods
```

The messages are in Spanish. The Telegram approvals in guardian use scripts from my own setup that are not included; without them it asks on screen. The mods share data through small JSON files, described in [CONTRATO.md](CONTRATO.md).

---

<a id="es"></a>

## Español

Cuatro mods que uso cada día para trabajar con Claude Code. Son parte del espacio de trabajo que monté alrededor de [Personal OS](https://github.com/pereztierradaniel-code/personal-os).

| Mod | Qué hace | Pruebas |
|---|---|---|
| **guardian** | Bloquea los comandos que leerían o enseñarían claves, las tapa en las salidas y pregunta antes de algo destructivo, explicándolo en lenguaje sencillo | 33 |
| **enrutador-modelos** | Manda cada subagente al modelo más barato que pueda hacer el trabajo. Nunca elige uno más caro | 15 |
| **panel-agentes** | Un panel junto al chat con el estado, el modelo, el coste y la última herramienta de cada agente | 8 |
| **plan-construye** | Un modelo planifica, yo apruebo, otro construye y el primero revisa, hasta 3 rondas | 5 |

Las aprobaciones por Telegram del guardián usan scripts de mi equipo que no están incluidos; sin ellos pregunta en pantalla. Los mods se pasan datos con archivos JSON pequeños, explicados en [CONTRATO.md](CONTRATO.md).
