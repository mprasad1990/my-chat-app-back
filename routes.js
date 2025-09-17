const express = require('express');
const router = express.Router();
const db = require('./db');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SECRET_KEY = process.env.SECRET_KEY; // store in .env in real projects

function authenticateToken(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.sendStatus(401);

  jwt.verify(token, SECRET_KEY, (err, user) => {
    if (err) return res.sendStatus(403);
    req.user = user;
    next();
  });
}

function checkStringType(input) {
  const isUrl = (() => {
    try {
      new URL(input);
      return true;
    } catch (_) {
      return false;
    }
  })();

  const isBase64 = /^data:image\/[a-zA-Z]+;base64,[A-Za-z0-9+/=\s]+$/.test(input);

  if (isBase64) return 'base64';
  if (isUrl) return 'url';
  return 'unknown';
}

// API to get users
router.get('/users', authenticateToken, (req, res) => {
  const { account_key } = req.user;
  db.query(`SELECT 
              u.id,
              u.account_key,
              u.full_name,
              u.username,
              u.email,
              u.avatar,
              u.profile_image,
              u.profile_image_type,
              cr.status AS request_status,
              cr.sender_key,
              cr.receiver_key,
              MAX(m.timestamp) AS last_message_timestamp,
              COUNT(CASE WHEN m.sender_key = u.account_key 
                      AND m.receiver_key = ? 
                      AND m.is_read = FALSE 
                      THEN 1 
                      ELSE NULL 
                    END) AS unread_count
            FROM users u
            INNER JOIN chat_requests cr
              ON (
                (cr.sender_key = ? AND cr.receiver_key = u.account_key)
                OR
                (cr.receiver_key = ? AND cr.sender_key = u.account_key)
              )
            LEFT JOIN messages m
              ON (
                (m.sender_key = ? AND m.receiver_key = u.account_key)
                OR
                (m.receiver_key = ? AND m.sender_key = u.account_key)
              )
            WHERE u.account_key != ?
              AND (cr.status IN ('pending', 'accepted') OR cr.status IS NULL)
            GROUP BY u.id, u.account_key, cr.sender_key, cr.receiver_key
            ORDER BY last_message_timestamp DESC`, 
    [account_key, account_key, account_key, account_key, account_key, account_key],
    (err, result) => {
    if (err) return res.status(500).send(err);

    let usersList = [];

    if(result){
      usersList = result.map((user) => {
        let sourceImage = '';
        let sharedImage = '';
        if (user.profile_image) {
          const imageConfig = JSON.parse(user.profile_image);
          sourceImage = `${process.env.BACKEND_URL}/user-data/${user.account_key}/source/${imageConfig.name}?timestamp=${Math.random()}`;
          sharedImage = `${process.env.BACKEND_URL}/user-data/${user.account_key}/shared/${imageConfig.name}?timestamp=${Math.random()}`;
        }
        return {
          account_key: user.account_key,
          full_name: user.full_name,
          username: user.username,
          email: user.email,
          avatar: user.avatar || 0,
          profile_image: user.profile_image || '',
          profile_image_type: user.profile_image_type || 'avatar',
          source_image: sourceImage,
          shared_image: sharedImage,
          request_status: user.request_status,
          unread_count: user.unread_count
        };
      })
    }

    res.json(usersList);
  });
});

router.post('/login', (req, res) => {
  const { username, password } = req.body;

  db.query('SELECT * FROM users WHERE username = ?', [username], async (err, results) => {
    if (err) return res.status(500).send(err);
    if (results.length === 0) return res.status(401).send({ message: 'Invalid username' });

    const user = results[0];
    const isMatch = await bcrypt.compare(password, user.password || password); // fallback for plain text test

    if (!isMatch) return res.status(401).send({ message: 'Invalid password' });

    const token = jwt.sign({ account_key: user.account_key, username: user.username }, SECRET_KEY, { expiresIn: '30d' });

    res.json({ token, user: { account_key: user.account_key, username: user.username, full_name: user.full_name } });
  });
});

router.get('/messages/:receiverKey', authenticateToken, (req, res) => {
  const { account_key: senderKey } = req.user;
  const { receiverKey } = req.params;

  db.query(
    `SELECT 
      m.id,
      m.sender_key, 
      m.receiver_key, 
      m.message, 
      m.timestamp, 
      m.is_read, 
      m.edited_at, 
      m.reply_to_message_id, 
      r.message AS reply_to_message 
    FROM messages m
    LEFT JOIN messages r
    ON m.reply_to_message_id = r.id
     WHERE (m.sender_key = ? AND m.receiver_key = ?)
        OR (m.sender_key = ? AND m.receiver_key = ?)
     ORDER BY m.timestamp ASC`,
    [senderKey, receiverKey, receiverKey, senderKey],
    (err, results) => {
      if (err) return res.status(500).send(err);
      res.json(results);
    }
  );
});

router.post('/fetch-profile', authenticateToken, (req, res) => {
  const { account_key } = req.user;

  db.query('SELECT * FROM users WHERE account_key = ?', [account_key], (err, results) => {
    if (err) return res.status(500).send(err);
    if (results.length === 0) return res.status(404).send({ message: 'User not found' });
    const user = results[0];
    let sourceImage = '';
    let sharedImage = '';
    if (user.profile_image) {
      const imageConfig = JSON.parse(user.profile_image);
      sourceImage = `${process.env.BACKEND_URL}/user-data/${account_key}/source/${imageConfig.name}?timestamp=${Math.random()}`;
      sharedImage = `${process.env.BACKEND_URL}/user-data/${account_key}/shared/${imageConfig.name}?timestamp=${Math.random()}`;
    }
    res.json({
      full_name: user.full_name,
      username: user.username,
      email: user.email,
      account_key: user.account_key,
      avatar: user.avatar || 0,
      profile_image: user.profile_image || '',
      profile_image_type: user.profile_image_type || 'avatar',
      source_image: sourceImage,
      shared_image: sharedImage
    });
  });
});

router.put('/update-profile', authenticateToken, async (req, res) => {
  const { full_name, username, email, password } = req.body;
  const { account_key } = req.user;

  if (!full_name || !username || !email) {
    return res.status(400).json({ error: 'Full name, username, and email are required.' });
  }

  try {
    // Check for duplicate username or email (excluding current user)
    db.query(
      'SELECT * FROM users WHERE (username = ? OR email = ?) AND account_key != ?',
      [username, email, account_key],
      async (err, results) => {
        if (err) return res.status(500).json({ error: 'Database error.' });
        if (results.length > 0) {
          return res.status(409).json({ error: 'Username or email already exists.' });
        }

        // Prepare update fields
        let updateFields = 'full_name = ?, username = ?, email = ?';
        let params = [full_name, username, email];

        if (password) {
          const hashedPassword = await bcrypt.hash(password, 10);
          updateFields += ', password = ?';
          params.push(hashedPassword);
        }

        params.push(account_key);

        db.query(
          `UPDATE users SET ${updateFields} WHERE account_key = ?`,
          params,
          (err, result) => {
            if (err) return res.status(500).json({ error: 'Database error.' });
            res.json({ success: true, message: 'Profile updated successfully.' });
          }
        );
      }
    );
  } 
  catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/update-profile-image', authenticateToken, async (req, res) => {
  const { account_key } = req.user;
  const { image_config, source_image, cropped_image } = req.body;

  try {
    
    db.query(
      `UPDATE users SET profile_image = ? WHERE account_key = ?`,
      [image_config, account_key],
      (err, result) => {
        if (err) return res.status(500).json({ error: 'Database error.' });

        // Save the image file if provided
        if (source_image) {

          if(checkStringType(source_image) === 'base64') {

            const imageExtension = 'jpg';

            // Remove base64 prefix and decode
            const base64Data  = source_image.replace(/^data:image\/\w+;base64,/, '');
            const buffer      = Buffer.from(base64Data, 'base64');

            // Create directory if not exists
            const dir = `./user-data/${account_key}/source`;

            // Save with detected extension
            const filePath = path.join(dir, `profile_image.${imageExtension}`);
            fs.writeFileSync(filePath, buffer);

          }
          
        }

        if (cropped_image) {
          const imageExtension = 'jpg';

          // Remove base64 prefix and decode
          const base64Data  = cropped_image.replace(/^data:image\/\w+;base64,/, '');
          const buffer      = Buffer.from(base64Data, 'base64');

          // Create directory if not exists
          const dir = `./user-data/${account_key}/shared`;

          // Save with detected extension
          const filePath = path.join(dir, `profile_image.${imageExtension}`);
          fs.writeFileSync(filePath, buffer);
        }

        res.json({ success: true, message: 'Profile image updated successfully.' });
      }



    );

  } 
  catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }

});

router.post('/signup', async (req, res) => {
  const { fullName, username, email, password } = req.body;

  if (!fullName || !username || !email || !password) {
    return res.status(400).json({ error: 'All fields are required.' });
  }

  try {

    const rawKey      = `${Date.now()}-${username}`;
    const accountKey  = crypto.createHash('sha256').update(rawKey).digest('hex');

    const hashedPassword = await bcrypt.hash(password, 10);

    const insertQuery = `
      INSERT INTO users (account_key, full_name, username, email, password)
      VALUES (?, ?, ?, ?, ?)
    `;

    db.query(insertQuery, [
      accountKey,
      fullName,
      username,
      email,
      hashedPassword
    ], (err, result) => {
      if (err) {
        if (err.code === 'ER_DUP_ENTRY') {
          return res.status(409).json({ error: 'Username or email already exists' });
        }
        console.error(err);
        return res.status(500).json({ error: 'Internal server error' });
      }

      const user = {
        id: result.insertId,
        full_name: fullName,
        username,
        email,
        account_key: accountKey
      };

      fs.mkdirSync(`./user-data/${accountKey}`, { recursive: true });
      fs.mkdirSync(`./user-data/${accountKey}/source`, { recursive: true });
      fs.mkdirSync(`./user-data/${accountKey}/shared`, { recursive: true });

      //const token = jwt.sign({ account_key: user.account_key, username: user.username }, SECRET_KEY, { expiresIn: '7d' });

      res.json({ user });
    });
    
  } 
  catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Username or email already exists' });
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/update-profile-image-settings', authenticateToken, async (req, res) => {
  const { account_key } = req.user;
  const { profile_image_type } = req.body;

  try {
    db.query(
      `UPDATE users SET profile_image_type = ? WHERE account_key = ?`,
      [profile_image_type, account_key],
      (err, result) => {
        if (err) return res.status(500).json({ error: 'Database error.' });
        res.json({ success: true, message: 'Profile image settings updated successfully.' });
      }
    );
  } 
  catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/update-avatar', authenticateToken, async (req, res) => {
  const { account_key } = req.user;
  const { avatar } = req.body;
  try {
    db.query(
      `UPDATE users SET avatar = ? WHERE account_key = ?`,
      [avatar, account_key],
      (err, result) => {
        if (err) return res.status(500).json({ error: 'Database error.' });
        res.json({ success: true, message: 'Avatar updated successfully.' });
      }
    );
  } 
  catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/get-chat-request-data', authenticateToken, (req, res) => {

  const { sender_key, receiver_key }  = req.body;

  if (!sender_key || !receiver_key) {
    return res.status(400).json({ error: 'Sender and receiver keys are required.' });
  }

  db.query(
    `SELECT * FROM chat_requests 
     WHERE (sender_key = ? AND receiver_key = ?) 
        OR (sender_key = ? AND receiver_key = ?)`,
    [sender_key, receiver_key, receiver_key, sender_key],
    (err, results) => {
      if (err) return res.status(500).json({ error: 'Database error.' });
      if (results.length === 0) return res.status(404).json({ error: 'Chat request not found.' });

      const chatRequest = results[0];
      res.json({
        status: chatRequest.status,
        sender_key: chatRequest.sender_key,
        receiver_key: chatRequest.receiver_key
      });
    }
  );

});

router.post('/update-chat-request-status', authenticateToken, (req, res) => {
  const { sender_key, receiver_key, status } = req.body;

  if (!sender_key || !receiver_key || !status) {
    return res.status(400).json({ error: 'Sender key, receiver key, and status are required.' });
  }

  db.query(
    `UPDATE chat_requests 
     SET status = ? 
     WHERE (sender_key = ? AND receiver_key = ?) 
        OR (sender_key = ? AND receiver_key = ?)`,
    [status, sender_key, receiver_key, receiver_key, sender_key],
    (err, result) => {
      if (err) return res.status(500).json({ error: 'Database error.' });
      if (result.affectedRows === 0) return res.status(404).json({ error: 'Chat request not found.' });

      //res.json({ success: true, message: 'Chat request status updated successfully.' });

      res.json({
        success: true,
        message: `Chat request ${status} successfully.`,
        sender_key: sender_key,
        receiver_key: receiver_key,
        status: status
      });
    }
  );
});

router.post('/search-users-autocomplete', authenticateToken, (req, res) => {
  const { searchTerm } = req.body;
  const { account_key } = req.user;
  if (!searchTerm) {
    return res.status(400).json({ error: 'Search term is required.' });
  }

  const query = `SELECT u.full_name, u.username, u.account_key, u.email
      FROM users u
      WHERE u.account_key != ?
        AND NOT EXISTS (
          SELECT 1
          FROM chat_requests cr
          WHERE (
            (cr.sender_key = ? AND cr.receiver_key = u.account_key)
            OR
            (cr.receiver_key = ? AND cr.sender_key = u.account_key)
          )
          AND cr.status IN ('pending', 'accepted')
        )
        AND (
          u.full_name LIKE CONCAT('%', ?, '%') OR
          u.username LIKE CONCAT('%', ?, '%')
        )
      LIMIT 10`;

  db.query(query, [account_key, account_key, account_key, searchTerm, searchTerm], (err, results) => {
    if (err) return res.status(500).json({ error: 'Database error.' });
    if (results.length === 0) return res.json([]); // No results found
    const suggestions = results.map(user => ({
      full_name: user.full_name,
      username: user.username,
      account_key: user.account_key,
      email: user.email
    }));
    res.json(suggestions);
  });
}); 

router.post('/send-chat-request', authenticateToken, async (req, res) => {
  const { account_key } = req.user; // Sender's account_key
  const { receiver_key } = req.body;

  try {
    // Check if a chat request already exists (pending or accepted)
    db.query(
      `SELECT * FROM chat_requests WHERE (sender_key = ? AND receiver_key = ?) OR (sender_key = ? AND receiver_key = ?) 
        AND status IN ('pending', 'accepted')`,
      [account_key, receiver_key, receiver_key, account_key],
      (checkErr, existingRequests) => {
        if (checkErr) return res.status(500).json({ error: 'Database error.' });

        if (existingRequests.length > 0) {
          return res.status(400).json({ error: 'Chat request already exists.' });
        }

        // Insert a new chat request
        db.query(
          `INSERT INTO chat_requests (sender_key, receiver_key, status, created_at) 
           VALUES (?, ?, 'pending', NOW())`,
          [account_key, receiver_key],
          (insertErr, result) => {
            if (insertErr) return res.status(500).json({ error: 'Failed to send chat request.' });
            res.json({ success: true, message: 'Chat request sent successfully.' });
          }
        );
      }
    );
  } 
  catch (err) {
    res.status(500).json({ error: 'Internal server error.' });
  }
});

router.post('/mark-as-read', authenticateToken, (req, res) => {
  const { account_key } = req.user; // current user
  const { sender_key }  = req.body; // the other user in chat

  db.query(
    `UPDATE messages SET is_read = 1 
     WHERE sender_key = ? AND receiver_key = ? AND is_read = 0`,
    [sender_key, account_key],
    (err, result) => {
      if (err) return res.status(500).json({ error: 'DB error' });
      res.json({ success: true });
    }
  );
});

module.exports = router;