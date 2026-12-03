// server/accountDeletion.js
//
// Deleting an account removes everything that belongs to it, as the spec
// asks: the user row, every character, each character's inventory, visited
// rooms, taken items and logs, and every friendship (sent or received).
//
// The tables use plain REFERENCES (no ON DELETE CASCADE), so the children
// are deleted by hand, oldest-dependent first, inside one transaction: either
// the whole account goes or nothing does.

// Every table that points at a character, by its character_id column.
const CHARACTER_TABLES = [
    'character_items',
    'character_visited_rooms',
    'character_taken_room_items',
    'combat_logs',
    'command_log',
];

export function deleteAccount(db, userId) {
    db.exec('BEGIN');
    try {
        for (const table of CHARACTER_TABLES) {
            db.prepare(`
                DELETE FROM ${table}
                WHERE character_id IN (SELECT id FROM characters WHERE user_id = ?)
            `).run(userId);
        }
        db.prepare('DELETE FROM characters WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM friendships WHERE requester_user_id = ? OR addressee_user_id = ?').run(userId, userId);
        db.prepare('DELETE FROM users WHERE id = ?').run(userId);
        db.exec('COMMIT');
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}