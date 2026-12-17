# Kotlin Echo

Install Docker with Compose v2. In this directory run

    docker compose run --build --rm echo

The first build downloads the toolchain. Look for `kotlin Echo and behavior checks passed`.
If the build context is missing, keep the folder inside the checkout.
To share just this project from a public Git clone, run `sh pack.sh`.
Unzip `echo-kotlin.zip` and open `examples/beginner/kotlin` inside it to repeat the command.

## Work through the contract

Open [the handler](../../../kotlin/examples/EchoServiceImpl.kt), [the schema](../../../proto/echo.proto)
and [the executable behavior table](../../../BDD.md) side by side.
Each run checks the same scenarios in your chosen language.

| Lessons | Change one thing at a time | What to check |
|---|---|---|
| 1–4 | Find Unary, change the echo prefix and rebuild. Restore it after the failure. | Scenarios 1–3 distinguish a successful call, an empty message and a rejected request. |
| 5 | Follow the response loop for counts 3 and 0. | Scenarios 4–5 check ordering and an empty stream. |
| 6 | Find how the handler joins the input messages. | Scenarios 6–8 include an empty input. |
| 7 | Trace when each bidi response is sent. | Scenarios 9–10 preserve input order. |
| 8–9 | Follow metadata and rejection paths, then inspect the cancellation cases. | Scenarios 11–18 cover trailers, unknown methods, deadlines and early termination. |

[Language guide](../../../kotlin/README.md) · [Tests and examples](../../../kotlin/TESTS.md)