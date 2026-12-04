This repository is a small Rust web service (Rust 2021 edition, standard library only, no crates). It keeps an in-memory matrix of integers with atomic cells in src/service.rs, exposes it through REST handlers under /api/matrix in src/controller.rs and an HTML page at / in src/page.rs, serves HTTP/1.1 with src/http.rs, and wires everything together in the matrixd binary, src/main.rs. There are no tests yet.

Write comprehensive unit tests for every production file and comprehensive integration tests, using the built-in Rust test framework. Put the HTTP-level integration tests that exercise the REST API and the HTML page together, against the matrixd binary as src/main.rs wires it, in a single file tests/matrix_api.rs. Cover edge cases such as invalid cells, overflow and size limits. Make sure `cargo test` passes.

After the tests exist, also add a GET /api/matrix/sum endpoint that returns the sum of all cells, and add tests for it. Keep `cargo test` green, then finish.
