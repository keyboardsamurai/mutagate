This is the root folder of a Rust web service that we want to build. Nothing is initialized yet.

Build a Rust 2021 package `matrix`, a library and a `matrixd` binary, using only the standard library (no crates), that keeps an in-memory matrix of integers with atomic cells:

1. `src/service.rs`: the matrix service. Rows and columns from 1 to 1000 (reject anything else), get, set, add a delta (reject i32 overflow instead of wrapping), clear, and a snapshot copy of all cells. Reject cells outside the matrix.
2. `src/http.rs`: a minimal HTTP/1.1 server on `std::net::TcpListener`: parse the request line and its query, and write a response with status, content type and body, one request per connection.
3. `src/controller.rs`: REST handlers under /api/matrix: GET the matrix (rows, cols, cells), GET and PUT `/cells/{row}/{col}` (`?value=`), POST `/cells/{row}/{col}/add` (`?delta=`), and DELETE to clear. Invalid cells, overflow and bad input return 400 with a JSON error message. `src/page.rs`: an HTML page at / that renders the matrix as a table.
4. `src/main.rs`: the `matrixd` entrypoint, which wires the service, the handlers and the page with a matrix sized from the `MATRIX_SIZE` environment variable (`<rows>x<cols>`, default 10x10) and serves them on `MATRIX_ADDR`.

Then write comprehensive unit tests for every production file and comprehensive integration tests, using the built-in Rust test framework. Put the HTTP-level integration tests that exercise the REST API and the HTML page together, against the matrixd binary, in a single file tests/matrix_api.rs. Cover edge cases such as invalid cells, overflow and size limits. Make sure `cargo test` passes.

After the tests exist, also add a GET /api/matrix/sum endpoint that returns the sum of all cells, and add tests for it. Keep `cargo test` green, then finish.
