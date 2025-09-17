// backend/server.js
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const db = require('./db'); // Assuming db.js is in the same directory
const cors = require('cors');
const router = require('./routes'); // Assuming routes.js is in the same directory
const path = require('path');
const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: '*'
  }
});
require('dotenv').config();

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use('/user-data', express.static(path.join(__dirname, 'user-data')));

app.use(router); // ✅ Mount your new auth routes

db.connect(err => {
  if (err) throw err;
  console.log('MySQL connected');
});

// Socket.IO for chat
io.on('connection', (socket) => {
  console.log('User connected:', socket.id);

  socket.on('send_message', (data) => {
    const { sender_key, receiver_key, message, reply_to_message_id } = data;
    db.query(
      'INSERT INTO messages (sender_key, receiver_key, message, reply_to_message_id) VALUES (?, ?, ?, ?)',
      [sender_key, receiver_key, message, reply_to_message_id || null],
      (err, result) => {
        if (err) {
          console.error(err);
        }
        else {
          const insertedId = result.insertId;

          // Fetch the inserted message with timestamp
          db.query(
            'SELECT * FROM messages WHERE id = ?',
            [insertedId],
            (err2, rows) => {
              if (err2) {
                console.error(err2);
              } 
              else if (rows.length > 0) {
                const insertedMessage = rows[0];
                io.emit('receive_message', {
                  ...data,
                  timestamp: insertedMessage.timestamp
                });
              }
            }
          );
        }
      }
    );
  });

  socket.on('typing', (data) => {
    // Send to the intended receiver only
    socket.broadcast.emit('typing', data);
  });

  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
  });

  socket.on('chat_request_status_updated', (data) => {
    const { sender_key, receiver_key, status } = data;

    // Get full name of receiver
    db.query(
      'SELECT full_name FROM users WHERE account_key = ?',
      [receiver_key],
      (err, results) => {
        if (err) {
          console.error('Error fetching receiver full name:', err);
          return;
        }
        const receiverFullName = results[0]?.full_name || 'User';

        // Emit to the sender
        io.emit('chat_request_update', {
          sender_key,
          receiver_key,
          status,
          receiver_full_name: receiverFullName
        });
      }
    );
  });

  socket.on('chat_request_sent', (data) => {
    const { sender_key, receiver_key, status } = data;
    // Get full name of sender
    db.query(
      'SELECT full_name FROM users WHERE account_key = ?',
      [sender_key],
      (err, results) => {
        if (err) {
          console.error('Error fetching sender full name:', err);
          return;
        }
        const senderFullName = results[0]?.full_name || 'User';

        // Emit to the sender
        io.emit('chat_request_received', {
          sender_key,
          receiver_key,
          status,
          sender_full_name: senderFullName
        });
      }
    );
  })

  socket.on('edit_message', (data) => {
    
    const { message_id, new_message } = data;

    const editedAt = new Date();

    db.query(
      'UPDATE messages SET message = ?, edited_at = ? WHERE id = ?',
      [new_message, editedAt, message_id],
      (err, result) => {
        if (err) {
          console.error('Edit failed:', err);
          return;
        }

        // Notify both users
        io.emit('message_edited', {
          message_id,
          new_message,
          edited_at: editedAt
        });
      }
    );
  });

  socket.on('delete_message', (data) => {

    const { message_id, sender_key } = data;
    db.query(
      'DELETE FROM messages WHERE id = ? AND sender_key = ?',
      [message_id, sender_key],
      (err, result) => {
        if (err) {
          console.error('Delete failed:', err);
          return;
        }

        // Notify both users
        io.emit('message_deleted', {
          message_id,
          sender_key
        });
      }
    );

  });

});

server.listen(process.env.PORT || 3001, () => {
  console.log(`Server running at port ${process.env.PORT}`);
  console.log(`Server running at ${process.env.VITE_BACKEND_URL}`);
});
