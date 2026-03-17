const express = require('express');
const path = require('path');
const apiRoutes = require('./src/routes/api');

const app = express();
const PORT = process.env.PORT || 3003; // WHY: 3000 = Accelerate Robotics, 3001 = Pokemon, 3002 = eric-race

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', apiRoutes);

app.listen(PORT, () => {
  console.log(`[carvana-tracker] Running at http://localhost:${PORT}`);
});
