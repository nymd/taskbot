import Foundation
import Observation
import TaskbotKit

@MainActor
@Observable
final class ChatsModel {
    var bots: [Bot] = []
    var channels: [Channel] = []
    var error: String?

    func reload(client: TaskbotClient) async {
    }
}
