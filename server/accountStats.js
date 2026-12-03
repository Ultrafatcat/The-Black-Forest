// server/accountStats.js
//
// The "adventure statistics" block on the Account page: monsters defeated,
// treasures found, and rooms explored. Own small module (same pattern as
// leaderboard.js) so the query is easy to test without a browser.
//
// A player can start several characters, so the stats belong to their newest
// one -- the same character Continue resumes and the Leaderboard shows.

// Returns { characterName, monstersDefeated, treasuresFound, roomsExplored },
// or null if the account has never made a character.
export function getAdventureStats(db, userId) {
    const character = db.prepare(`
        SELECT id, name, monsters_defeated, rooms_explored
        FROM characters
        WHERE user_id = ?
        ORDER BY id DESC
        LIMIT 1
    `).get(userId);

    if (!character) {
        return null;
    }

    // Treasures found = distinct treasure items this character has picked up.
    // The take is recorded per character and stays recorded after the item is
    // dropped or sold, so dropping a treasure doesn't erase the find.
    const treasures = db.prepare(`
        SELECT COUNT(*) AS found
        FROM character_taken_room_items cti
        JOIN room_items ri ON ri.id = cti.room_item_id
        JOIN items i ON i.id = ri.item_id
        WHERE cti.character_id = ? AND i.is_treasure = 1
    `).get(character.id);

    return {
        characterName: character.name,
        monstersDefeated: character.monsters_defeated,
        treasuresFound: treasures.found,
        roomsExplored: character.rooms_explored,
    };
}