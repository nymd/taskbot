import Foundation

/// The Connected apps calls: the connected apps with their accounts, renaming an account,
/// disconnecting an account or an app, and the read-only tool policies.
extension TaskbotClient {
    /// `GET /api/apps?limit=1` -> `{ connectedApps }`. The catalogue in `apps` is ignored.
    public func connectionApps() async throws -> [ConnectionsApp] {
        let response: ConnectionsResponse = try await send(path: "/apps?limit=1", method: "GET")
        return response.connectedApps
    }

    /// `PATCH /api/apps/:slug/accounts/:id` with `{ alias }` -> `{ account }`.
    /// The server lowercases and trims the label; it must match `^[a-z0-9][a-z0-9_-]{0,31}$`.
    /// - Throws: `.server(400, _)` when the label is invalid, `.conflict(_)` when another live
    ///   account of the same app already uses it, `.notFound` when the account is gone.
    public func renameConnectionAccount(slug: String, accountID: String, alias: String) async throws -> ConnectionsAccount {
        struct Body: Encodable { let alias: String }
        let response: ConnectionAccountResponse = try await send(
            path: "/apps/\(Self.escaped(slug))/accounts/\(Self.escaped(accountID))",
            method: "PATCH",
            body: Body(alias: alias)
        )
        return response.account
    }

    /// `DELETE /api/apps/:slug/accounts/:id` -> `{ ok }`. Disconnects one account.
    public func disconnectConnectionAccount(slug: String, accountID: String) async throws {
        let response: OkResponse = try await send(
            path: "/apps/\(Self.escaped(slug))/accounts/\(Self.escaped(accountID))",
            method: "DELETE"
        )
        _ = response
    }

    /// `DELETE /api/apps/:slug` -> `{ ok }`. Disconnects every account of the app.
    public func disconnectConnection(slug: String) async throws {
        let response: OkResponse = try await send(path: "/apps/\(Self.escaped(slug))", method: "DELETE")
        _ = response
    }

    /// `GET /api/policies` -> `{ policies }`. Read-only: the server refuses deleting a policy
    /// from a phone, so the screen shows them without an "ask again" action.
    public func connectionPolicies() async throws -> [ConnectionsPolicy] {
        let response: ConnectionsPoliciesResponse = try await send(path: "/policies", method: "GET")
        return response.policies
    }
}
